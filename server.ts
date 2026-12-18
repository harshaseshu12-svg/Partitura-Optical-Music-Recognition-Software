/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import express, { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile, spawn, ChildProcess } from 'child_process';
import { promisify } from 'util';
import { createServer as createViteServer } from 'vite';
import dotenv from 'dotenv';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

const execFileAsync = promisify(execFile);
const LOCAL_HOMR_BIN = path.join(process.cwd(), '.homr-venv', 'bin', 'homr');
process.env.DISABLE_HMR = 'true';

// Two independent homr engine worker queues (1 dedicated Orchestral Studio slot + 1 dedicated Solo Software slot)
// Each slot is pinned to half the available CPU cores (1 core each on a 2-core container) so they run truly
// concurrently without fighting over the same ONNX/OpenMP thread pool.
type HomrEngineSlot = 'orchestral' | 'solo';
const TOTAL_CPU_CORES = Math.max(1, os.cpus()?.length || 2);
const PER_INSTANCE_THREADS = Math.max(1, Math.floor(TOTAL_CPU_CORES / 2));

function getDynamicThreadBudget(engine: HomrEngineSlot): number {
  const otherEngineActive = Array.from(activeHomrProcesses.values()).some(
    (p) => !p.killed && p.engine !== engine
  );
  return otherEngineActive ? PER_INSTANCE_THREADS : TOTAL_CPU_CORES;
}

let orchestralHomrLock: Promise<void> = Promise.resolve();
let soloHomrLock: Promise<void> = Promise.resolve();

interface ActiveHomrProcess {
  proc: ChildProcess;
  engine: HomrEngineSlot;
  killed: boolean;
}

const activeHomrProcesses = new Map<string, ActiveHomrProcess>();

class HomrCancelledError extends Error {
  constructor(message = 'Transcription stopped by user.') {
    super(message);
    this.name = 'HomrCancelledError';
  }
}

interface RhythmCheckReport {
  edits: { measure: number; summary: string }[];
  warnings: { measure: number; summary: string }[];
  checkedMeasures: number;
  balancedMeasures: number;
}

interface HomrJobResult {
  filename: string;
  musicxml: string;
  pagesProcessed: number;
  elapsedMs: number;
  fallbackSystemsCount?: number;
  rhythmCheck?: RhythmCheckReport;
}

interface HomrJobRecord {
  jobId: string;
  engine: HomrEngineSlot;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  cancelled: boolean;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  pagesTotal: number;
  result: HomrJobResult | null;
  error: string | null;
  waiters: Set<() => void>;
}

const homrJobs = new Map<string, HomrJobRecord>();

function notifyHomrJobWaiters(record: HomrJobRecord) {
  for (const wake of Array.from(record.waiters)) {
    try {
      wake();
    } catch {
      // ignore
    }
  }
  record.waiters.clear();
}

function terminateChildProcessTree(entry: ActiveHomrProcess) {
  if (entry.killed) return;
  entry.killed = true;
  const { proc } = entry;
  const pid = proc.pid;
  const sendSignal = (sig: NodeJS.Signals) => {
    try {
      if (pid) {
        // Kill entire process group since child is spawned with detached: true
        process.kill(-pid, sig);
        return;
      }
    } catch {
      // Fallback to killing direct child handle
    }
    try {
      proc.kill(sig);
    } catch {
      // Process already exited
    }
  };
  sendSignal('SIGTERM');
  const forceTimer = setTimeout(() => {
    if (proc.exitCode === null && proc.signalCode === null) {
      sendSignal('SIGKILL');
    }
  }, 1500);
  forceTimer.unref?.();
}

function cancelHomrJobById(jobId: string): { found: boolean; killed: boolean; status: string } {
  const record = homrJobs.get(jobId);
  if (!record) {
    return { found: false, killed: false, status: 'not_found' };
  }
  record.cancelled = true;
  if (record.status === 'queued' || record.status === 'running') {
    record.status = 'cancelled';
    record.finishedAt = Date.now();
    record.error = 'Transcription stopped by user.';
  }
  const active = activeHomrProcesses.get(jobId);
  let killed = false;
  if (active) {
    terminateChildProcessTree(active);
    activeHomrProcesses.delete(jobId);
    killed = true;
  }
  notifyHomrJobWaiters(record);
  return { found: true, killed, status: record.status };
}

function killHomrJobsByScope(scope: 'all' | HomrEngineSlot = 'all'): {
  cancelledJobIds: string[];
  killedCount: number;
} {
  const cancelledJobIds: string[] = [];
  let killedCount = 0;

  for (const [id, record] of homrJobs.entries()) {
    if (scope !== 'all' && record.engine !== scope) continue;
    if (record.status === 'queued' || record.status === 'running' || activeHomrProcesses.has(id)) {
      const res = cancelHomrJobById(id);
      cancelledJobIds.push(id);
      if (res.killed) killedCount++;
    }
  }

  for (const [id, active] of activeHomrProcesses.entries()) {
    if (scope !== 'all' && active.engine !== scope) continue;
    terminateChildProcessTree(active);
    activeHomrProcesses.delete(id);
    killedCount++;
    if (!cancelledJobIds.includes(id)) cancelledJobIds.push(id);
  }

  return { cancelledJobIds, killedCount };
}

function acquireHomrSlotLock(engine: HomrEngineSlot): { wait: Promise<void>; release: () => void } {
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  if (engine === 'solo') {
    const prev = soloHomrLock;
    soloHomrLock = next;
    return { wait: prev, release };
  }
  const prev = orchestralHomrLock;
  orchestralHomrLock = next;
  return { wait: prev, release };
}

function runCancellableChild(
  jobId: string | null,
  engine: HomrEngineSlot,
  bin: string,
  args: string[],
  options: { cwd: string; timeoutMs: number; env: NodeJS.ProcessEnv }
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const record = jobId ? homrJobs.get(jobId) : undefined;
    if (record?.cancelled) {
      return reject(new HomrCancelledError());
    }

    const proc = spawn(bin, args, {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const entry: ActiveHomrProcess = { proc, engine, killed: false };
    const trackKey = jobId || `${engine}-sync-${crypto.randomBytes(6).toString('hex')}`;
    activeHomrProcesses.set(trackKey, entry);

    let stdout = '';
    let stderr = '';
    const MAX_BUF = 12 * 1024 * 1024;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      terminateChildProcessTree(entry);
      settled = true;
      activeHomrProcesses.delete(trackKey);
      const err: any = new Error(`homr process timed out after ${Math.round(options.timeoutMs / 1000)}s.`);
      err.stderr = stderr;
      reject(err);
    }, options.timeoutMs);

    proc.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_BUF) stdout += chunk.toString('utf-8');
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_BUF) stderr += chunk.toString('utf-8');
    });

    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeHomrProcesses.delete(trackKey);
      reject(err);
    });

    proc.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeHomrProcesses.delete(trackKey);
      if (record?.cancelled || entry.killed) {
        return reject(new HomrCancelledError());
      }
      if (code === 0) {
        return resolve({ stdout, stderr });
      }
      const err: any = new Error(
        signal
          ? `homr process terminated by signal ${signal}`
          : `Command failed with exit code ${code}: ${bin}`
      );
      err.code = code;
      err.signal = signal;
      err.stdout = stdout;
      err.stderr = stderr;
      reject(err);
    });
  });
}

function pruneOldHomrJobs() {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [id, job] of homrJobs.entries()) {
    if (
      job.createdAt < cutoff &&
      (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled')
    ) {
      homrJobs.delete(id);
    }
  }
}

function formatHomrErrorMessage(err: any, mode: 'orchestral' | 'solo' = 'orchestral'): string {
  const rawStderr = typeof err?.stderr === 'string' ? err.stderr : '';
  let cleanMessage = err?.message || 'Failed to run homr transcription.';
  if (/No staffs found/i.test(rawStderr) || /No staffs found/i.test(cleanMessage)) {
    return mode === 'solo'
      ? 'homr could not detect a complete musical staff on the page — verify the scan is crisp, upright, and contains standard sheet music.'
      : 'homr could not detect a complete musical staff in this strip — try expanding Top/Bot Y slightly in Step 4 so the full staff and margins are visible.';
  }
  if (/No noteheads or clefs found/i.test(rawStderr) || /No noteheads or clefs found/i.test(cleanMessage)) {
    return mode === 'solo'
      ? 'homr found no readable clefs or noteheads on one of the pages — exclude cover/blank pages from the page queue and try again.'
      : 'homr could not detect any noteheads or clefs in this strip — verify the crop includes the clef and notation.';
  }
  if (rawStderr) {
    const meaningfulLines = rawStderr
      .split('\n')
      .map((l: string) => l.trim())
      .filter(
        (l: string) =>
          l.length > 0 &&
          !l.includes('RuntimeWarning') &&
          !l.includes('site-packages') &&
          !l.startsWith('avg =') &&
          !l.startsWith('ret =')
      );
    if (meaningfulLines.length > 0) {
      cleanMessage = meaningfulLines[meaningfulLines.length - 1]
        .replace(/\/tmp\/homr-(?:job|solo)-[^/\s]+\/[^\s:]+:?\s*/g, '')
        .slice(0, 300);
    }
  }
  return cleanMessage;
}

dotenv.config();

const app = express();
// Bound anonymous use of the server's Gemini key on public deployments.
const geminiRoutes = new Set(['/api/identify-parts', '/api/detect-clef-key-header', '/api/studio-assistant']);
const configuredGeminiLimit = Number.parseInt(process.env.GEMINI_DAILY_REQUEST_LIMIT || '60', 10);
const geminiDailyLimit = Number.isFinite(configuredGeminiLimit) && configuredGeminiLimit > 0
  ? configuredGeminiLimit : 60;
let geminiDay = Math.floor(Date.now() / 86_400_000);
let geminiRequests = 0;
app.use((req, res, next) => {
  if (process.env.NODE_ENV !== 'production' || req.method !== 'POST' || !geminiRoutes.has(req.path)) return next();
  const day = Math.floor(Date.now() / 86_400_000);
  if (day !== geminiDay) { geminiDay = day; geminiRequests = 0; }
  if (geminiRequests >= geminiDailyLimit) {
    return res.status(429).json({ error: 'GEMINI_DAILY_LIMIT', message: 'Daily Gemini request limit reached. Try again tomorrow.' });
  }
  geminiRequests++;
  next();
});
app.use(express.json({ limit: '50mb' }));

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Connection', 'keep-alive');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

app.use(
  express.static(path.join(process.cwd(), 'public'), {
    maxAge: '1h',
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.js') || filePath.endsWith('.mjs')) {
        res.setHeader('Content-Type', 'application/javascript; charset=UTF-8');
      }
      if (filePath.endsWith('sw.js') || filePath.endsWith('manifest.json')) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
      }
      if (filePath.endsWith('manifest.json')) {
        res.setHeader('Content-Type', 'application/manifest+json; charset=UTF-8');
      }
    },
  })
);

export interface ReconstructedTextLine {
  text: string;
  cleanText: string;
  box_2d: [number, number, number, number]; // [ymin, xmin, ymax, xmax] 0-1000 on full page
  pageNumber: number;
}

export interface StaveBand {
  staveNumber: number;
  ymin: number;
  ymax: number;
  centerY: number;
  labelBox?: [number, number, number, number];
}

export interface IdentifiedPart {
  staveIndex: number;
  name: string;
  shortName: string;
  section: 'Woodwinds' | 'Brass' | 'Percussion' | 'Strings' | 'Keyboards' | 'Vocal' | 'Other';
  clef: 'treble' | 'bass' | 'alto' | 'tenor' | 'percussion';
  transposition: string;
  box_2d: [number, number, number, number]; // [ymin, xmin, ymax, xmax] 0-1000 on full page
  staveBand?: [number, number]; // [ymin, ymax] 0-1000
}

interface StaveAnchor {
  staveNumber: number;
  staveBand: [number, number];
  centerY: number;
  labelBox: [number, number, number, number];
  textHint?: string;
}

app.post('/api/identify-parts', async (req: Request, res: Response) => {
  try {
    const {
      aiScanImage,
      isLeftHalfCrop = true,
      leftMarginLines = [],
      detectedStaveBands = [],
      pdfMeta = {},
      fileName = 'score.pdf',
      pageNumber = 1,
      pageCount = 1,
    } = req.body as {
      aiScanImage?: string;
      isLeftHalfCrop?: boolean;
      leftMarginLines?: ReconstructedTextLine[];
      detectedStaveBands?: StaveBand[];
      pdfMeta?: { title?: string; author?: string; subject?: string; creator?: string };
      fileName?: string;
      pageNumber?: number;
      pageCount?: number;
    };

    const apiKey = process.env.GEMINI_API_KEY || process.env.API_KEY || '';
    if (!apiKey) {
      return res.status(401).json({
        error: 'NO_API_KEY',
        message: 'Gemini API key is not configured. Please check the Settings > Secrets panel.',
      });
    }

    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        timeout: 14000,
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    // Build unified stave anchors combining pixel-detected staves and PDF vector text labels
    const staveAnchors: StaveAnchor[] = [];
    if (detectedStaveBands.length > 0 && leftMarginLines.length === detectedStaveBands.length) {
      for (let i = 0; i < detectedStaveBands.length; i++) {
        const b = detectedStaveBands[i];
        const vec = leftMarginLines[i];
        staveAnchors.push({
          staveNumber: i + 1,
          staveBand: [b.ymin, b.ymax],
          centerY: b.centerY,
          labelBox: vec.box_2d,
          textHint: vec.text,
        });
      }
    } else if (detectedStaveBands.length > 0) {
      const usedVec = new Set<number>();
      for (let i = 0; i < detectedStaveBands.length; i++) {
        const b = detectedStaveBands[i];
        let matchedVecIdx = -1;
        let bestDist = Infinity;
        for (let v = 0; v < leftMarginLines.length; v++) {
          if (usedVec.has(v)) continue;
          const vCenter = (leftMarginLines[v].box_2d[0] + leftMarginLines[v].box_2d[2]) / 2;
          const dist = Math.abs(vCenter - b.centerY);
          if (dist <= 16 && dist < bestDist) {
            bestDist = dist;
            matchedVecIdx = v;
          }
        }
        if (matchedVecIdx !== -1) {
          usedVec.add(matchedVecIdx);
          const vec = leftMarginLines[matchedVecIdx];
          staveAnchors.push({
            staveNumber: i + 1,
            staveBand: [b.ymin, b.ymax],
            centerY: b.centerY,
            labelBox: vec.box_2d,
            textHint: vec.text,
          });
        } else {
          staveAnchors.push({
            staveNumber: i + 1,
            staveBand: [b.ymin, b.ymax],
            centerY: b.centerY,
            labelBox: b.labelBox || [
              Math.max(0, b.centerY - 4),
              68,
              Math.min(1000, b.centerY + 4),
              96,
            ],
          });
        }
      }
    } else if (leftMarginLines.length > 0) {
      for (let i = 0; i < leftMarginLines.length; i++) {
        const vec = leftMarginLines[i];
        const centerY = Math.round((vec.box_2d[0] + vec.box_2d[2]) / 2);
        staveAnchors.push({
          staveNumber: i + 1,
          staveBand: [Math.max(0, vec.box_2d[0] - 4), Math.min(1000, vec.box_2d[2] + 4)],
          centerY,
          labelBox: vec.box_2d,
          textHint: vec.text,
        });
      }
    }

    const anchorLinesText =
      staveAnchors.length > 0
        ? staveAnchors
            .map(
              (a) =>
                `#${a.staveNumber}: staff Y=[${a.staveBand[0]}..${a.staveBand[1]}], label box_2d=[${a.labelBox.join(',')}]${
                  a.textHint ? `, text="${a.textHint}"` : ''
                }`
            )
            .join('\n')
        : '(No pre-detected staves — read visually from top to bottom)';

    const prompt = `Scan this left-half view of Page ${pageNumber} from the score "${fileName}".
The image shows the left 50% of the score page (containing all instrument labels, brackets, clefs, key/time signatures, and opening measures).
${
  staveAnchors.length > 0
    ? `Detected musical staves from top to bottom (1 to ${staveAnchors.length}, marked #1..#${staveAnchors.length} on the left edge):\n${anchorLinesText}\n\nIMPORTANT: Return exactly ${staveAnchors.length} entries in "parts", corresponding 1-to-1 with staves #1 through #${staveAnchors.length} from top to bottom. If an instrument like Piano (Pno.), Harp, or Organ spans a 2-stave grand staff across two consecutive # markers, return two separate entries (e.g. "Pno. (RH)" with treble clef and "Pno. (LH)" with bass clef).`
    : 'Identify every instrument staff from top to bottom (1 to N). Do not guess or assume instruments that are not on this page.'
}
For each staff, return:
- name: Full instrument name as printed (e.g. "Flute 1", "Clarinet in Bb 1", "C Inst. (High)", "Bb Inst.", "Pno. (RH)")
- shortName: Score abbreviation (e.g. "Picc.", "Fl. 1", "C Inst.", "Bb Inst.", "Pno. RH")
- section: One of "Woodwinds", "Brass", "Percussion", "Strings", "Keyboards", "Vocal", "Other"
- clef: One of "treble", "bass", "alto", "tenor", "percussion"
- transposition: Accurate instrument transposition — e.g. "Concert Pitch" (Flute, Oboe, Bassoon, Trombone, Tuba, Strings, Piano), "In Eb" (Alto Saxophone, Eb Alto Clarinet), "In Eb (8vb)" (Baritone Saxophone), "In Bb" (Clarinet, Soprano Saxophone, Trumpet, Cornet, Flugelhorn), "In Bb (8vb)" (Tenor Saxophone, Bass Clarinet), "In F" (French Horn, English Horn), "In A" (Clarinet in A), "In G" (Alto Flute), "In C (8va)" (Piccolo, Glockenspiel), "In C (8vb)" (Contrabass, Contrabassoon), or "Unpitched" (drums/cymbals).
- box_2d: [ymin, xmin, ymax, xmax] around the printed instrument label.`;

    const contentsParts: any[] = [{ text: prompt }];

    if (aiScanImage) {
      const isPng = aiScanImage.startsWith('data:image/png');
      const cleanData = aiScanImage.replace(/^data:[^;]+;base64,/, '');
      contentsParts.push({
        inlineData: {
          mimeType: isPng ? 'image/png' : 'image/jpeg',
          data: cleanData,
        },
      });
    }

    const responseSchema = {
      type: Type.OBJECT,
      properties: {
        title: { type: Type.STRING },
        composer: { type: Type.STRING },
        ensembleType: { type: Type.STRING },
        keySignature: { type: Type.STRING },
        timeSignature: { type: Type.STRING },
        parts: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              name: { type: Type.STRING },
              shortName: { type: Type.STRING },
              section: { type: Type.STRING },
              clef: { type: Type.STRING },
              transposition: { type: Type.STRING },
              box_2d: {
                type: Type.ARRAY,
                items: { type: Type.INTEGER },
              },
            },
            required: ['name', 'shortName', 'section', 'clef', 'transposition', 'box_2d'],
          },
        },
      },
      required: ['title', 'composer', 'ensembleType', 'keySignature', 'timeSignature', 'parts'],
    };

    const callModel = async (model: string, thinkingLevel?: ThinkingLevel) => {
      const response = await ai.models.generateContent({
        model,
        contents: { parts: contentsParts },
        config: {
          responseMimeType: 'application/json',
          responseSchema,
          ...(thinkingLevel ? { thinkingConfig: { thinkingLevel } } : {}),
        },
      });
      if (!response.text) throw new Error(`Empty response from ${model}`);
      const parsed = JSON.parse(response.text);
      if (!Array.isArray(parsed.parts) || parsed.parts.length === 0) {
        throw new Error(`No parts returned from ${model}`);
      }
      return parsed;
    };

    let parsedResult: any = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        parsedResult = await Promise.any([
          callModel('gemini-3.6-flash', ThinkingLevel.LOW),
          callModel('gemini-3.5-flash-lite', ThinkingLevel.MINIMAL),
          callModel('gemini-3.5-flash', ThinkingLevel.LOW),
          callModel('gemini-3.1-flash-lite', ThinkingLevel.MINIMAL),
          callModel('gemini-3.8-flash', ThinkingLevel.LOW),
        ]);
        if (parsedResult) break;
      } catch (err) {
        if (attempt === 1) throw err;
        await new Promise((r) => setTimeout(r, 600));
      }
    }

    let rawParts: any[] = [...parsedResult.parts];

    // If the AI combined a 2-stave Grand Staff (e.g. Piano / Harp / Organ) into 1 entry
    // so rawParts has 1 fewer item than staveAnchors, expand that Grand Staff entry into RH and LH.
    if (staveAnchors.length > 1 && rawParts.length === staveAnchors.length - 1) {
      let grandIdx = -1;
      for (let i = rawParts.length - 1; i >= 0; i--) {
        const nm = (rawParts[i].name || '').toLowerCase();
        const sec = (rawParts[i].section || '').toLowerCase();
        if (
          sec === 'keyboards' ||
          nm.includes('pno') ||
          nm.includes('piano') ||
          nm.includes('harp') ||
          nm.includes('organ') ||
          nm.includes('celesta')
        ) {
          grandIdx = i;
          break;
        }
      }
      if (grandIdx !== -1) {
        const base = rawParts[grandIdx];
        const baseName = (base.name || 'Piano').replace(/\s*\((RH|LH)\)\s*$/i, '');
        const baseShort = (base.shortName || 'Pno.').replace(/\s*(RH|LH)\s*$/i, '');
        rawParts.splice(
          grandIdx,
          1,
          {
            ...base,
            name: `${baseName} (RH)`,
            shortName: `${baseShort} RH`,
            section: 'Keyboards',
            clef: 'treble',
          },
          {
            ...base,
            name: `${baseName} (LH)`,
            shortName: `${baseShort} LH`,
            section: 'Keyboards',
            clef: 'bass',
          }
        );
      }
    }

    const usedAnchorIndices = new Set<number>();
    const exactAnchorMatch = staveAnchors.length === rawParts.length && staveAnchors.length > 0;

    const finalParts: IdentifiedPart[] = rawParts.map((p: any, idx: number) => {
      let lockedBox: [number, number, number, number] | undefined;
      let matchedStaveBand: [number, number] | undefined;

      if (exactAnchorMatch) {
        lockedBox = staveAnchors[idx].labelBox;
        matchedStaveBand = staveAnchors[idx].staveBand;
        usedAnchorIndices.add(idx);
      } else if (staveAnchors.length > 0) {
        // Match to closest unused staveAnchor by vertical order / position
        const targetIdx = Math.min(
          staveAnchors.length - 1,
          Math.round((idx / Math.max(1, rawParts.length - 1)) * (staveAnchors.length - 1))
        );
        const chosenIdx = !usedAnchorIndices.has(idx) && idx < staveAnchors.length ? idx : targetIdx;
        usedAnchorIndices.add(chosenIdx);
        lockedBox = staveAnchors[chosenIdx].labelBox;
        matchedStaveBand = staveAnchors[chosenIdx].staveBand;
      }

      if (!lockedBox) {
        if (Array.isArray(p.box_2d) && p.box_2d.length === 4) {
          const rawXMin = Number(p.box_2d[1]) || 0;
          const rawXMax = Number(p.box_2d[3]) || 0;
          // Only scale X by 0.5 if the model returned coordinates > 125 (i.e. in left-half crop scale rather than full-page scale)
          const xScale = isLeftHalfCrop && rawXMin > 115 ? 0.5 : 1.0;
          lockedBox = [
            Math.max(0, Math.min(1000, Math.round(Number(p.box_2d[0]) || 0))),
            Math.max(0, Math.min(1000, Math.round(rawXMin * xScale))),
            Math.max(0, Math.min(1000, Math.round(Number(p.box_2d[2]) || 0))),
            Math.max(0, Math.min(1000, Math.round(rawXMax * xScale))),
          ];
        } else {
          const fallbackY = Math.round(110 + (idx / Math.max(1, rawParts.length - 1)) * 810);
          lockedBox = [fallbackY - 5, 75, fallbackY + 5, 125];
        }
      }

      if (!matchedStaveBand) {
        matchedStaveBand = [Math.max(0, lockedBox[0] - 4), Math.min(1000, lockedBox[2] + 4)];
      }

      const validSections = ['Woodwinds', 'Brass', 'Percussion', 'Strings', 'Keyboards', 'Vocal', 'Other'];
      const validClefs = ['treble', 'bass', 'alto', 'tenor', 'percussion'];

      const section = validSections.includes(p.section) ? p.section : 'Other';
      const clef = validClefs.includes((p.clef || '').toLowerCase())
        ? (p.clef.toLowerCase() as IdentifiedPart['clef'])
        : 'treble';

      return {
        staveIndex: idx + 1,
        name: p.name || `Staff ${idx + 1}`,
        shortName: p.shortName || (p.name || '').slice(0, 6),
        section,
        clef,
        transposition: p.transposition || 'Concert Pitch',
        box_2d: lockedBox,
        staveBand: matchedStaveBand,
      };
    });

    res.json({
      title: parsedResult.title || pdfMeta.title || fileName.replace(/\.[^/.]+$/, '').replace(/[_-]/g, ' '),
      composer: parsedResult.composer || pdfMeta.author || 'Unknown Composer',
      ensembleType: parsedResult.ensembleType || 'Orchestral Score',
      keySignature: parsedResult.keySignature || 'Score in C',
      timeSignature: parsedResult.timeSignature || '4/4',
      pageNumber,
      pageCount,
      partsCount: finalParts.length,
      parts: finalParts,
    });
  } catch (err: any) {
    console.error('Error in /api/identify-parts:', err);
    res.status(500).json({
      error: 'SCORE_ANALYSIS_ERROR',
      message: err.message || 'Failed to identify instrument parts with AI model.',
    });
  }
});

function resolveValidatedHomrBaseUrl(): { url: string | null; error?: string } {
  const raw = (process.env.HOMR_SERVICE_URL || '').trim();
  if (!raw || !/^https:\/\//i.test(raw)) {
    // Treat empty or placeholder values (e.g. "no", "none", "local") as unset so the built-in local homr engine is used
    return { url: null };
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { url: null };
  }

  const host = parsed.hostname.toLowerCase();
  const isBlockedHost =
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.internal') ||
    host.startsWith('127.') ||
    host.startsWith('10.') ||
    host.startsWith('169.254.') ||
    host.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80:');

  if (isBlockedHost) {
    return {
      url: null,
      error: 'HOMR_SERVICE_URL cannot point to loopback, private, or metadata network addresses.',
    };
  }

  // Strip trailing slashes so we safely append /health or /transcribe
  return { url: `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}` };
}

function isLocalHomrAvailable(): boolean {
  try {
    return fs.existsSync(LOCAL_HOMR_BIN);
  } catch {
    return false;
  }
}

let homrBootstrapPromise: Promise<void> | null = null;

async function ensureLocalHomrInstalled(): Promise<void> {
  if (isLocalHomrAvailable()) return;
  if (homrBootstrapPromise) return homrBootstrapPromise;

  homrBootstrapPromise = (async () => {
    const projectRoot = process.cwd();
    const uvDir = path.join(projectRoot, '.homr-bin');
    const venvDir = path.join(projectRoot, '.homr-venv');
    const cmd = [
      `rm -rf "${uvDir}" "${venvDir}"`,
      `curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR="${uvDir}" sh`,
      `"${uvDir}/uv" venv "${venvDir}" --python 3.11`,
      `"${uvDir}/uv" pip install --python "${venvDir}/bin/python" homr onnxruntime`,
    ].join(' && ');
    await execFileAsync('sh', ['-c', cmd], {
      cwd: projectRoot,
      timeout: 180_000,
      maxBuffer: 12 * 1024 * 1024,
    });
    if (!isLocalHomrAvailable()) {
      throw new Error('Built-in homr engine setup finished without creating the homr executable.');
    }
  })().finally(() => {
    homrBootstrapPromise = null;
  });

  return homrBootstrapPromise;
}

const RESILIENT_HOMR_PY = String.raw`
import hashlib
import json
import math
import os
import shutil
import sys
import xml.etree.ElementTree as ET
import cv2
import numpy as np
import onnxruntime as ort

try:
    os.nice(10)
except Exception:
    pass

# Pin ONNX Runtime intra-op threads, disable active spin-waiting so Node.js HTTP requests
# are never starved on 2-vCPU containers, and cache InferenceSession instances in RAM.
_orig_ort_session = ort.InferenceSession
_ort_session_cache = {}
def _bounded_ort_session(path_or_bytes, sess_options=None, *args, **kwargs):
    threads = max(1, int(os.environ.get("HOMR_ORT_THREADS", "1")))
    providers = kwargs.get("providers")
    cache_key = None
    if isinstance(path_or_bytes, str) and not args:
        prov_key = tuple(providers) if isinstance(providers, (list, tuple)) else None
        if len(kwargs) == 0 or (len(kwargs) == 1 and "providers" in kwargs):
            cache_key = (path_or_bytes, threads, prov_key)
            cached = _ort_session_cache.get(cache_key)
            if cached is not None:
                return cached
    if sess_options is None:
        sess_options = ort.SessionOptions()
    sess_options.intra_op_num_threads = threads
    sess_options.inter_op_num_threads = 1
    sess_options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    try:
        sess_options.add_session_config_entry("session.intra_op.allow_spinning", "0")
        sess_options.add_session_config_entry("session.inter_op.allow_spinning", "0")
    except Exception:
        pass
    session = _orig_ort_session(path_or_bytes, sess_options=sess_options, *args, **kwargs)
    if cache_key is not None:
        _ort_session_cache[cache_key] = session
    return session
ort.InferenceSession = _bounded_ort_session

from homr.main import ProcessingConfig, download_weights, process_image
from homr.music_xml_generator import XmlGeneratorArguments

STRIP_CACHE_DIR = os.path.join("/tmp", "homr-strip-cache-v2")
os.makedirs(STRIP_CACHE_DIR, exist_ok=True)

def parse_time_sig(ts_str):
    if not ts_str:
        return 4, 4
    s = str(ts_str).strip().lower()
    if s in ("c", "common"):
        return 4, 4
    if s in ("cut", "alla breve", "¢"):
        return 2, 2
    if "/" in s:
        parts = s.split("/", 1)
        try:
            b = max(1, min(16, int(parts[0].strip())))
            bt = max(1, min(16, int(parts[1].strip())))
            return b, bt
        except Exception:
            pass
    return 4, 4

def prepare_strip(src_path, dst_path, enhance=False):
    img = cv2.imread(src_path, cv2.IMREAD_GRAYSCALE)
    if img is None:
        return src_path, True

    # Trim dead horizontal white margins so homr's 1920px resize maximizes staff/notehead size
    ink_mask = img < 235
    col_has_ink = np.any(ink_mask, axis=0)
    if np.any(col_has_ink):
        xs = np.where(col_has_ink)[0]
        x0 = max(0, int(xs[0]) - 28)
        x1 = min(img.shape[1], int(xs[-1]) + 29)
        if x1 - x0 >= max(64, int(img.shape[1] * 0.2)):
            img = img[:, x0:x1]

    p2, p98 = np.percentile(img, (1, 99))
    is_already_crisp = bool((p98 - p2) > 155)

    if enhance:
        # Gently boost contrast on faint scans/thin staff lines without destroying anti-aliasing
        if p98 > p2 + 10:
            img = np.clip((img.astype(np.float32) - p2) * (255.0 / (p98 - p2)), 0, 255).astype(np.uint8)
        # Slightly darken thin ink strokes so small clefs/staff lines stand out clearly
        kernel = np.ones((2, 2), np.uint8)
        eroded = cv2.erode(img, kernel, iterations=1)
        img = np.minimum(img, cv2.addWeighted(img, 0.55, eroded, 0.45, 0))

    h, w = img.shape[:2]
    # Guarantee final height at homr's 1920px width is >= 420px (strictly > SegNet's 320px window)
    scale_to_1920 = 1920.0 / max(1, w)
    min_src_h = int(math.ceil(420.0 / scale_to_1920))
    pad_x = max(24, int(round(w * 0.02)))
    min_pad_y = max(36, int(round(h * 0.35)))
    target_h = max(h + min_pad_y * 2, min_src_h)
    pad_top = max(min_pad_y, (target_h - h) // 2)
    pad_bot = max(min_pad_y, target_h - h - pad_top)

    padded = cv2.copyMakeBorder(
        img,
        pad_top,
        pad_bot,
        pad_x,
        pad_x,
        cv2.BORDER_CONSTANT,
        value=255,
    )
    cv2.imwrite(dst_path, padded, [int(cv2.IMWRITE_JPEG_QUALITY), 95])
    return dst_path, is_already_crisp

def build_tacet_xml(dst_path, measure_count, beats, beat_type):
    count = max(1, min(32, int(measure_count or 4)))
    divisions = 4
    whole_dur = max(1, int(round((divisions * 4 * beats) / max(1, beat_type))))
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<score-partwise version="3.1">',
        '  <part-list><score-part id="P1"><part-name>Part 1</part-name></score-part></part-list>',
        '  <part id="P1">',
    ]
    for i in range(1, count + 1):
        lines.append(f'    <measure number="{i}">')
        if i == 1:
            lines.append('      <attributes>')
            lines.append(f'        <divisions>{divisions}</divisions>')
            lines.append('        <key><fifths>0</fifths></key>')
            lines.append(f'        <time><beats>{beats}</beats><beat-type>{beat_type}</beat-type></time>')
            lines.append('        <clef><sign>G</sign><line>2</line></clef>')
            lines.append('      </attributes>')
        lines.append(f'      <note><rest measure="yes"/><duration>{whole_dur}</duration><voice>1</voice></note>')
        lines.append('    </measure>')
    lines.append('  </part>')
    lines.append('</score-partwise>')
    with open(dst_path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    return dst_path

def lcm_int(a, b):
    a = max(1, int(a))
    b = max(1, int(b))
    return min(960, (a // math.gcd(a, b)) * b)

def get_part_divisions(part_el):
    div_el = part_el.find(".//attributes/divisions")
    if div_el is not None and div_el.text:
        try:
            v = int(div_el.text.strip())
            if v > 0:
                return v
        except Exception:
            pass
    return 4

def scale_durations(measure_el, factor):
    if factor == 1:
        return
    for d in measure_el.findall(".//duration"):
        if d.text:
            try:
                v = int(d.text.strip())
                if v > 0:
                    d.text = str(int(round(v * factor)))
            except Exception:
                pass

def merge_xml_files(xml_paths, out_path):
    trees = []
    for p in xml_paths:
        try:
            t = ET.parse(p)
            part = t.getroot().find("part")
            if part is not None and len(part.findall("measure")) > 0:
                trees.append((t, part, get_part_divisions(part)))
        except Exception:
            pass

    if not trees:
        raise RuntimeError("No valid MusicXML measures were generated.")

    if len(trees) == 1:
        trees[0][0].write(out_path, encoding="UTF-8", xml_declaration=True)
        return

    target_div = 1
    for _, _, d in trees:
        target_div = lcm_int(target_div, d)

    base_tree, base_part, base_div = trees[0]
    active_key = None
    active_time = None
    active_clef = None
    measure_num = 0

    for idx, (tree, part, part_div) in enumerate(trees):
        scale = target_div / float(part_div)
        measures = list(part.findall("measure"))
        for m_idx, m in enumerate(measures):
            measure_num += 1
            m.set("number", str(measure_num))
            if scale != 1.0:
                scale_durations(m, scale)

            attr = m.find("attributes")
            if attr is not None:
                div_el = attr.find("divisions")
                if measure_num == 1:
                    if div_el is not None:
                        div_el.text = str(target_div)
                    else:
                        new_div = ET.Element("divisions")
                        new_div.text = str(target_div)
                        attr.insert(0, new_div)
                elif div_el is not None:
                    attr.remove(div_el)

                key_el = attr.find("key")
                if key_el is not None:
                    f_el = key_el.find("fifths")
                    kf = f_el.text.strip() if (f_el is not None and f_el.text) else None
                    if kf is not None:
                        if idx > 0 and m_idx == 0 and kf == active_key:
                            attr.remove(key_el)
                        else:
                            active_key = kf

                time_el = attr.find("time")
                if time_el is not None:
                    b_el = time_el.find("beats")
                    bt_el = time_el.find("beat-type")
                    tk = (
                        f"{b_el.text.strip()}/{bt_el.text.strip()}"
                        if (b_el is not None and b_el.text and bt_el is not None and bt_el.text)
                        else None
                    )
                    if tk is not None:
                        if idx > 0 and m_idx == 0 and tk == active_time:
                            attr.remove(time_el)
                        else:
                            active_time = tk

                clef_el = attr.find("clef")
                if clef_el is not None:
                    s_el = clef_el.find("sign")
                    l_el = clef_el.find("line")
                    ck = (
                        f"{s_el.text.strip()}:{(l_el.text.strip() if (l_el is not None and l_el.text) else '')}"
                        if (s_el is not None and s_el.text)
                        else None
                    )
                    if ck is not None:
                        if idx > 0 and m_idx == 0 and ck == active_clef:
                            attr.remove(clef_el)
                        else:
                            active_clef = ck

                if len(list(attr)) == 0:
                    m.remove(attr)

            if idx > 0:
                base_part.append(m)

    base_tree.write(out_path, encoding="UTF-8", xml_declaration=True)

def compute_strip_cache_key(src_path, expected_measures, time_sig_str):
    try:
        with open(src_path, "rb") as f:
            raw = f.read()
        h = hashlib.sha256()
        h.update(raw)
        h.update(f"|m={expected_measures}|ts={time_sig_str}".encode("utf-8"))
        return h.hexdigest()
    except Exception:
        return None

def execute_job_spec(job_spec_path):
    with open(job_spec_path, "r", encoding="utf-8") as f:
        spec = json.load(f)

    project_root = spec.get("projectRoot")
    if project_root and project_root not in sys.path:
        sys.path.insert(0, project_root)

    try:
        from omr.rhythm_checker import verify_and_fix_strip_rhythm
    except Exception:
        verify_and_fix_strip_rhythm = None

    config = ProcessingConfig(
        enable_debug=False,
        enable_cache=False,
        write_staff_positions=False,
        read_staff_positions=False,
        selected_staff=-1,
        transformer_use_gpu=False,
        segnet_use_gpu=False,
        coreml_encoder=False,
        title_detection=False,
    )
    xml_args = XmlGeneratorArguments(large_page=False, metronome=None, tempo=None)

    inputs = spec["inputs"]
    measure_counts = spec.get("measureCounts", [])
    time_sig_str = spec.get("timeSignature", "4/4")
    beats, beat_type = parse_time_sig(time_sig_str)
    tmp_dir = spec["tmpDir"]

    xml_paths = []
    fallback_indices = []
    global_edits = []
    global_warnings = []
    total_checked_measures = 0
    total_balanced_measures = 0
    measure_offset = 0

    for idx, src_path in enumerate(inputs):
        expected_measures = measure_counts[idx] if idx < len(measure_counts) else 4
        cache_key = compute_strip_cache_key(src_path, expected_measures, time_sig_str)
        cache_file = os.path.join(STRIP_CACHE_DIR, f"{cache_key}.json") if cache_key else None

        if cache_file and os.path.exists(cache_file):
            try:
                with open(cache_file, "r", encoding="utf-8") as cf:
                    cached_entry = json.load(cf)
                cached_xml_path = os.path.join(tmp_dir, f"cached_{idx + 1:03d}.musicxml")
                with open(cached_xml_path, "w", encoding="utf-8") as xf:
                    xf.write(cached_entry["musicxml"])
                if cached_entry.get("isTacet"):
                    fallback_indices.append(idx + 1)
                rc = cached_entry.get("rhythmCheck") or {}
                strip_m_count = int(cached_entry.get("measureCount", expected_measures))
                total_checked_measures += int(rc.get("checkedMeasures", strip_m_count))
                total_balanced_measures += int(rc.get("balancedMeasures", strip_m_count))
                for ed in rc.get("edits", []):
                    g_m = measure_offset + int(ed.get("localMeasureIndex", 0)) + 1
                    global_edits.append({"measure": g_m, "summary": str(ed.get("summary", ""))})
                for wn in rc.get("warnings", []):
                    g_m = measure_offset + int(wn.get("localMeasureIndex", 0)) + 1
                    global_warnings.append({"measure": g_m, "summary": str(wn.get("summary", ""))})
                measure_offset += strip_m_count
                xml_paths.append(cached_xml_path)
                continue
            except Exception:
                pass

        norm_path = os.path.join(tmp_dir, f"norm_{idx + 1:03d}.jpg")
        prepared, is_crisp = prepare_strip(src_path, norm_path, enhance=False)
        used_img_path = prepared

        out_xml = None
        try:
            out_xml = process_image(prepared, config, xml_args)
        except Exception as first_err:
            err_msg = str(first_err)
            # Only run the 2nd contrast-enhanced pass if the strip wasn't already high-contrast ink
            if (not is_crisp) and ("No noteheads or clefs found" in err_msg or "No staffs found" in err_msg):
                try:
                    enh_path = os.path.join(tmp_dir, f"enh_{idx + 1:03d}.jpg")
                    prepared_enh, _ = prepare_strip(src_path, enh_path, enhance=True)
                    used_img_path = prepared_enh
                    out_xml = process_image(prepared_enh, config, xml_args)
                except Exception:
                    out_xml = None
            else:
                out_xml = None

        if out_xml and os.path.exists(out_xml):
            strip_m_count = 0
            try:
                t_check = ET.parse(out_xml)
                p_check = t_check.getroot().find("part")
                if p_check is not None:
                    strip_m_count = len(p_check.findall("measure"))
            except Exception:
                strip_m_count = 0

            rc_payload = {"checkedMeasures": strip_m_count, "balancedMeasures": strip_m_count, "edits": [], "warnings": []}
            if verify_and_fix_strip_rhythm is not None and strip_m_count > 0:
                try:
                    rc = verify_and_fix_strip_rhythm(used_img_path, out_xml, time_sig_str)
                    rc_payload = rc
                    total_checked_measures += int(rc.get("checkedMeasures", strip_m_count))
                    total_balanced_measures += int(rc.get("balancedMeasures", 0))
                    for ed in rc.get("edits", []):
                        g_m = measure_offset + int(ed.get("localMeasureIndex", 0)) + 1
                        global_edits.append({"measure": g_m, "summary": str(ed.get("summary", ""))})
                    for wn in rc.get("warnings", []):
                        g_m = measure_offset + int(wn.get("localMeasureIndex", 0)) + 1
                        global_warnings.append({"measure": g_m, "summary": str(wn.get("summary", ""))})
                except Exception:
                    pass

            if cache_file:
                try:
                    with open(out_xml, "r", encoding="utf-8") as xf:
                        xml_str = xf.read()
                    with open(cache_file, "w", encoding="utf-8") as cf:
                        json.dump(
                            {
                                "musicxml": xml_str,
                                "isTacet": False,
                                "measureCount": strip_m_count,
                                "rhythmCheck": rc_payload,
                            },
                            cf,
                        )
                except Exception:
                    pass

            measure_offset += strip_m_count
            xml_paths.append(out_xml)
        else:
            tacet_path = os.path.join(tmp_dir, f"tacet_{idx + 1:03d}.musicxml")
            build_tacet_xml(tacet_path, expected_measures, beats, beat_type)
            xml_paths.append(tacet_path)
            fallback_indices.append(idx + 1)
            tacet_m = max(1, min(32, int(expected_measures or 4)))
            measure_offset += tacet_m
            total_checked_measures += tacet_m
            total_balanced_measures += tacet_m
            if cache_file:
                try:
                    with open(tacet_path, "r", encoding="utf-8") as xf:
                        xml_str = xf.read()
                    with open(cache_file, "w", encoding="utf-8") as cf:
                        json.dump(
                            {
                                "musicxml": xml_str,
                                "isTacet": True,
                                "measureCount": tacet_m,
                                "rhythmCheck": {
                                    "checkedMeasures": tacet_m,
                                    "balancedMeasures": tacet_m,
                                    "edits": [],
                                    "warnings": [],
                                },
                            },
                            cf,
                        )
                except Exception:
                    pass

    merged_out = os.path.join(tmp_dir, "output.musicxml")
    merge_xml_files(xml_paths, merged_out)

    meta_out = os.path.join(tmp_dir, "meta.json")
    with open(meta_out, "w", encoding="utf-8") as f:
        json.dump(
            {
                "fallbackIndices": fallback_indices,
                "rhythmCheck": {
                    "edits": global_edits,
                    "warnings": global_warnings,
                    "checkedMeasures": total_checked_measures,
                    "balancedMeasures": total_balanced_measures,
                },
            },
            f,
        )

def main():
    ort.set_default_logger_severity(3)
    download_weights(False, False, False)

    if len(sys.argv) > 1 and sys.argv[1] == "--daemon":
        # Pre-warm a dummy 640x420 blank white strip so SegNet + Transformer ONNX sessions
        # are already compiled and resident in RAM before the first user job arrives!
        try:
            warm_dir = os.path.join("/tmp", "homr-prewarm")
            os.makedirs(warm_dir, exist_ok=True)
            warm_img = os.path.join(warm_dir, "warm.jpg")
            if not os.path.exists(warm_img):
                blank = np.full((420, 640), 255, dtype=np.uint8)
                cv2.line(blank, (20, 180), (620, 180), 0, 2)
                cv2.line(blank, (20, 192), (620, 192), 0, 2)
                cv2.line(blank, (20, 204), (620, 204), 0, 2)
                cv2.line(blank, (20, 216), (620, 216), 0, 2)
                cv2.line(blank, (20, 228), (620, 228), 0, 2)
                cv2.imwrite(warm_img, blank)
            cfg = ProcessingConfig(
                enable_debug=False,
                enable_cache=False,
                write_staff_positions=False,
                read_staff_positions=False,
                selected_staff=-1,
                transformer_use_gpu=False,
                segnet_use_gpu=False,
                coreml_encoder=False,
                title_detection=False,
            )
            xargs = XmlGeneratorArguments(large_page=False, metronome=None, tempo=None)
            try:
                process_image(warm_img, cfg, xargs)
            except Exception:
                pass
        except Exception:
            pass

        sys.stdout.write(json.dumps({"event": "daemon_ready"}) + "\n")
        sys.stdout.flush()

        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                cmd = json.loads(line)
                spec_path = cmd.get("jobSpecPath")
                req_id = cmd.get("reqId", "")
                execute_job_spec(spec_path)
                sys.stdout.write(json.dumps({"event": "job_done", "reqId": req_id, "ok": True}) + "\n")
                sys.stdout.flush()
            except Exception as e:
                sys.stdout.write(
                    json.dumps({"event": "job_done", "reqId": cmd.get("reqId", "") if isinstance(cmd, dict) else "", "ok": False, "error": str(e)})
                    + "\n"
                )
                sys.stdout.flush()
        return

    execute_job_spec(sys.argv[1])

if __name__ == "__main__":
    main()
`;

interface PersistentHomrDaemon {
  proc: ChildProcess;
  scriptPath: string;
  ready: boolean;
  pending: Map<string, { resolve: () => void; reject: (err: Error) => void }>;
}

let orchestralDaemon: PersistentHomrDaemon | null = null;

function ensureOrchestralHomrDaemon(): PersistentHomrDaemon {
  if (orchestralDaemon && orchestralDaemon.proc.exitCode === null && !orchestralDaemon.proc.killed) {
    return orchestralDaemon;
  }

  const daemonDir = path.join(os.tmpdir(), 'homr-daemon-runtime');
  fs.mkdirSync(daemonDir, { recursive: true });
  const scriptPath = path.join(daemonDir, 'resilient_homr_daemon.py');
  fs.writeFileSync(scriptPath, RESILIENT_HOMR_PY, 'utf-8');

  const venvBinDir = path.dirname(LOCAL_HOMR_BIN);
  const localPythonBin = path.join(venvBinDir, 'python');

  const proc = spawn(localPythonBin, [scriptPath, '--daemon'], {
    cwd: daemonDir,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PATH: `${venvBinDir}:${process.env.PATH || ''}`,
      HOMR_ORT_THREADS: '1',
      OMP_NUM_THREADS: '1',
      OPENBLAS_NUM_THREADS: '1',
      MKL_NUM_THREADS: '1',
      NUMEXPR_NUM_THREADS: '1',
      OMP_WAIT_POLICY: 'PASSIVE',
    },
  });

  const daemon: PersistentHomrDaemon = {
    proc,
    scriptPath,
    ready: false,
    pending: new Map(),
  };

  let stdoutBuf = '';
  proc.stdout?.on('data', (chunk: Buffer) => {
    stdoutBuf += chunk.toString('utf-8');
    let nlIdx: number;
    while ((nlIdx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, nlIdx).trim();
      stdoutBuf = stdoutBuf.slice(nlIdx + 1);
      if (!line.startsWith('{')) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.event === 'daemon_ready') {
          daemon.ready = true;
        } else if (msg.event === 'job_done' && msg.reqId) {
          const waiter = daemon.pending.get(msg.reqId);
          if (waiter) {
            daemon.pending.delete(msg.reqId);
            if (msg.ok) {
              waiter.resolve();
            } else {
              waiter.reject(new Error(msg.error || 'homr daemon job failed.'));
            }
          }
        }
      } catch {
        // ignore non-json stdout lines
      }
    }
  });

  proc.on('close', () => {
    if (orchestralDaemon === daemon) {
      orchestralDaemon = null;
    }
    for (const [, waiter] of daemon.pending.entries()) {
      waiter.reject(new HomrCancelledError('homr worker restarted or cancelled.'));
    }
    daemon.pending.clear();
  });

  orchestralDaemon = daemon;
  return daemon;
}

async function runLocalHomrJob(
  decodedImages: { buffer: Buffer; ext: string }[],
  safeStem: string,
  options?: { measureCounts?: number[]; timeSignature?: string; jobId?: string }
): Promise<HomrJobResult> {
  // Dedicated Orchestral Studio worker slot (runs independently of Solo Software)
  const { wait, release } = acquireHomrSlotLock('orchestral');
  await wait;

  const jobId = options?.jobId ?? null;
  const record = jobId ? homrJobs.get(jobId) : undefined;
  if (record?.cancelled) {
    release();
    throw new HomrCancelledError();
  }

  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'homr-job-'));
  const started = Date.now();
  try {
    if (!isLocalHomrAvailable()) {
      await ensureLocalHomrInstalled();
    }
    if (record?.cancelled) {
      throw new HomrCancelledError();
    }
    const inputPaths: string[] = [];
    for (let i = 0; i < decodedImages.length; i++) {
      const fileName = `input_${String(i + 1).padStart(3, '0')}.${decodedImages[i].ext}`;
      const fullPath = path.join(tmpDir, fileName);
      await fs.promises.writeFile(fullPath, decodedImages[i].buffer);
      inputPaths.push(fullPath);
    }

    const jobSpecPath = path.join(tmpDir, 'job_spec.json');
    await fs.promises.writeFile(
      jobSpecPath,
      JSON.stringify({
        projectRoot: process.cwd(),
        tmpDir,
        inputs: inputPaths,
        measureCounts: Array.isArray(options?.measureCounts) ? options!.measureCounts : [],
        timeSignature: options?.timeSignature || '4/4',
      }),
      'utf-8'
    );

    const daemon = ensureOrchestralHomrDaemon();
    const reqId = jobId || `req-${crypto.randomBytes(6).toString('hex')}`;
    const entry: ActiveHomrProcess = { proc: daemon.proc, engine: 'orchestral', killed: false };
    activeHomrProcesses.set(reqId, entry);

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          daemon.pending.delete(reqId);
          terminateChildProcessTree(entry);
          orchestralDaemon = null;
          reject(new Error('homr process timed out after 240s.'));
        }, 240_000);

        daemon.pending.set(reqId, {
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });

        daemon.proc.stdin?.write(JSON.stringify({ reqId, jobSpecPath }) + '\n');
      });
    } finally {
      activeHomrProcesses.delete(reqId);
    }

    if (record?.cancelled) {
      throw new HomrCancelledError();
    }

    const xmlPath = path.join(tmpDir, 'output.musicxml');
    if (!fs.existsSync(xmlPath)) {
      throw new Error('homr finished processing but did not produce a .musicxml file.');
    }

    const musicxml = await fs.promises.readFile(xmlPath, 'utf-8');
    let fallbackSystemsCount = 0;
    let rhythmCheck: RhythmCheckReport | undefined;
    try {
      const metaRaw = await fs.promises.readFile(path.join(tmpDir, 'meta.json'), 'utf-8');
      const meta = JSON.parse(metaRaw) as {
        fallbackIndices?: number[];
        rhythmCheck?: RhythmCheckReport;
      };
      if (Array.isArray(meta.fallbackIndices)) {
        fallbackSystemsCount = meta.fallbackIndices.length;
      }
      if (meta.rhythmCheck) {
        rhythmCheck = meta.rhythmCheck;
      }
    } catch {
      // ignore meta read errors
    }

    return {
      filename: `${safeStem}.musicxml`,
      musicxml,
      pagesProcessed: decodedImages.length,
      elapsedMs: Date.now() - started,
      fallbackSystemsCount,
      rhythmCheck,
    };
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    release();
  }
}

interface SoloHomrOptions {
  detectTitle: boolean;
  largePage: boolean;
  metronomeBpm: number | null;
  tempoBpm: number | null;
  runRhythmCheck: boolean;
}

const SOLO_RHYTHM_CHECK_PY = String.raw`
import json
import sys
import xml.etree.ElementTree as ET

def main():
    project_root = sys.argv[1]
    xml_path = sys.argv[2]
    first_img = sys.argv[3]
    page_count = int(sys.argv[4])

    if project_root and project_root not in sys.path:
        sys.path.insert(0, project_root)

    tree = ET.parse(xml_path)
    root = tree.getroot()
    parts = root.findall("part")
    if not parts:
        print(json.dumps({"edits": [], "warnings": [], "checkedMeasures": 0, "balancedMeasures": 0}))
        return

    staves_el = parts[0].find(".//attributes/staves")
    stave_count = 1
    if staves_el is not None and staves_el.text:
        try:
            stave_count = max(1, int(staves_el.text.strip()))
        except Exception:
            stave_count = 1

    # Single-page, single-staff solo sheets can run full visual V-RLE beam & beat verification
    if page_count == 1 and len(parts) == 1 and stave_count == 1:
        from omr.rhythm_checker import verify_and_fix_strip_rhythm
        rc = verify_and_fix_strip_rhythm(first_img, xml_path)
        edits = [
            {"measure": int(ed.get("localMeasureIndex", 0)) + 1, "summary": str(ed.get("summary", ""))}
            for ed in rc.get("edits", [])
        ]
        warnings = [
            {"measure": int(wn.get("localMeasureIndex", 0)) + 1, "summary": str(wn.get("summary", ""))}
            for wn in rc.get("warnings", [])
        ]
        print(
            json.dumps(
                {
                    "edits": edits,
                    "warnings": warnings,
                    "checkedMeasures": int(rc.get("checkedMeasures", 0)),
                    "balancedMeasures": int(rc.get("balancedMeasures", 0)),
                }
            )
        )
        return

    # Multi-page or grand-staff piano scores: run safe non-destructive measure beat-balance audit
    measures = parts[0].findall("measure")
    active_div = 4
    active_beats = 4
    active_beat_type = 4
    balanced = 0
    warnings = []
    for idx, m in enumerate(measures):
        attr = m.find("attributes")
        if attr is not None:
            d_el = attr.find("divisions")
            if d_el is not None and d_el.text:
                try:
                    v = int(d_el.text.strip())
                    if v > 0:
                        active_div = v
                except Exception:
                    pass
            t_el = attr.find("time")
            if t_el is not None:
                b_el = t_el.find("beats")
                bt_el = t_el.find("beat-type")
                if b_el is not None and b_el.text and bt_el is not None and bt_el.text:
                    try:
                        active_beats = max(1, int(b_el.text.strip()))
                        active_beat_type = max(1, int(bt_el.text.strip()))
                    except Exception:
                        pass

        expected_dur = int(round((active_div * 4.0 * active_beats) / max(1, active_beat_type)))
        actual_dur = 0
        for n in m.findall("note"):
            if n.find("grace") is not None or n.find("chord") is not None:
                continue
            v_el = n.find("voice")
            voice = v_el.text.strip() if (v_el is not None and v_el.text) else "1"
            if voice != "1":
                continue
            dur_el = n.find("duration")
            if dur_el is not None and dur_el.text:
                try:
                    actual_dur += int(dur_el.text.strip())
                except Exception:
                    pass

        if abs(actual_dur - expected_dur) <= 0:
            balanced += 1
        else:
            beats_val = (actual_dur / float(max(1, active_div))) * (active_beat_type / 4.0)
            b_str = str(int(round(beats_val))) if abs(beats_val - round(beats_val)) < 0.01 else f"{beats_val:.2f}".rstrip("0").rstrip(".")
            warnings.append(
                {
                    "measure": idx + 1,
                    "summary": f"{b_str}/{active_beats} beats ({active_beats}/{active_beat_type}) — review durations",
                }
            )

    print(
        json.dumps(
            {
                "edits": [],
                "warnings": warnings,
                "checkedMeasures": len(measures),
                "balancedMeasures": balanced,
            }
        )
    )

if __name__ == "__main__":
    main()
`;

const SOLO_NATIVE_HOMR_PY = String.raw`
import os
import sys
import onnxruntime as ort

try:
    os.nice(10)
except Exception:
    pass

# Pin ONNX Runtime intra-op threads and reuse cached sessions across pages in multi-page Solo scores
_orig_ort_session = ort.InferenceSession
_ort_session_cache = {}
def _bounded_ort_session(path_or_bytes, sess_options=None, *args, **kwargs):
    threads = max(1, int(os.environ.get("HOMR_ORT_THREADS", "1")))
    providers = kwargs.get("providers")
    cache_key = None
    if isinstance(path_or_bytes, str) and not args:
        prov_key = tuple(providers) if isinstance(providers, (list, tuple)) else None
        if len(kwargs) == 0 or (len(kwargs) == 1 and "providers" in kwargs):
            cache_key = (path_or_bytes, threads, prov_key)
            cached = _ort_session_cache.get(cache_key)
            if cached is not None:
                return cached
    if sess_options is None:
        sess_options = ort.SessionOptions()
    sess_options.intra_op_num_threads = threads
    sess_options.inter_op_num_threads = 1
    sess_options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    try:
        sess_options.add_session_config_entry("session.intra_op.allow_spinning", "0")
        sess_options.add_session_config_entry("session.inter_op.allow_spinning", "0")
    except Exception:
        pass
    session = _orig_ort_session(path_or_bytes, sess_options=sess_options, *args, **kwargs)
    if cache_key is not None:
        _ort_session_cache[cache_key] = session
    return session
ort.InferenceSession = _bounded_ort_session

from homr.main import main

if __name__ == "__main__":
    sys.argv = ["homr"] + sys.argv[1:]
    main()
`;

async function runSoloNativeHomrJob(
  decodedImages: { buffer: Buffer; ext: string }[],
  safeStem: string,
  options: SoloHomrOptions,
  jobId: string
): Promise<HomrJobResult> {
  // Dedicated Solo Software worker slot (runs concurrently alongside Orchestral Studio)
  const { wait, release } = acquireHomrSlotLock('solo');
  await wait;

  const record = homrJobs.get(jobId);
  if (record?.cancelled) {
    release();
    throw new HomrCancelledError();
  }

  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'homr-solo-'));
  const started = Date.now();
  try {
    if (!isLocalHomrAvailable()) {
      await ensureLocalHomrInstalled();
    }
    if (record?.cancelled) {
      throw new HomrCancelledError();
    }

    const inputPaths: string[] = [];
    for (let i = 0; i < decodedImages.length; i++) {
      const fileName = `page_${String(i + 1).padStart(3, '0')}.${decodedImages[i].ext}`;
      const fullPath = path.join(tmpDir, fileName);
      await fs.promises.writeFile(fullPath, decodedImages[i].buffer);
      inputPaths.push(fullPath);
    }

    // Build native homr CLI argument list directly from the selected Solo Software options
    const args: string[] = [];
    if (!options.detectTitle) {
      args.push('--no-title');
    }
    if (options.largePage) {
      args.push('--output-large-page');
    }
    if (options.metronomeBpm !== null) {
      args.push('--output-metronome', String(options.metronomeBpm));
    }
    if (options.tempoBpm !== null) {
      args.push('--output-tempo', String(options.tempoBpm));
    }
    args.push(...inputPaths);

    const venvBinDir = path.dirname(LOCAL_HOMR_BIN);
    const localPythonBin = path.join(venvBinDir, 'python');
    const soloRunnerPath = path.join(tmpDir, 'run_solo_homr.py');
    await fs.promises.writeFile(soloRunnerPath, SOLO_NATIVE_HOMR_PY, 'utf-8');

    const threadStr = String(getDynamicThreadBudget('solo'));
    await runCancellableChild(jobId, 'solo', localPythonBin, [soloRunnerPath, ...args], {
      cwd: tmpDir,
      timeoutMs: 300_000,
      env: {
        ...process.env,
        PATH: `${venvBinDir}:${process.env.PATH || ''}`,
        HOMR_ORT_THREADS: threadStr,
        OMP_NUM_THREADS: threadStr,
        OPENBLAS_NUM_THREADS: threadStr,
        MKL_NUM_THREADS: threadStr,
        NUMEXPR_NUM_THREADS: threadStr,
      },
    });

    if (record?.cancelled) {
      throw new HomrCancelledError();
    }

    // Native homr writes <first_input_stem>.musicxml (whether 1 page or multi-page concatenated)
    const expectedXml = path.join(tmpDir, 'page_001.musicxml');
    let xmlPath = fs.existsSync(expectedXml) ? expectedXml : '';
    if (!xmlPath) {
      const files = await fs.promises.readdir(tmpDir);
      const found = files.find((f) => f.endsWith('.musicxml'));
      if (found) xmlPath = path.join(tmpDir, found);
    }
    if (!xmlPath || !fs.existsSync(xmlPath)) {
      throw new Error('homr finished processing but did not produce a .musicxml file.');
    }

    let rhythmCheck: RhythmCheckReport | undefined;
    if (options.runRhythmCheck && !record?.cancelled) {
      try {
        const checkScriptPath = path.join(tmpDir, 'solo_rhythm_check.py');
        await fs.promises.writeFile(checkScriptPath, SOLO_RHYTHM_CHECK_PY, 'utf-8');
        const { stdout } = await runCancellableChild(
          jobId,
          'solo',
          localPythonBin,
          [checkScriptPath, process.cwd(), xmlPath, inputPaths[0], String(inputPaths.length)],
          {
            cwd: tmpDir,
            timeoutMs: 45_000,
            env: {
              ...process.env,
              OMP_NUM_THREADS: threadStr,
              OPENBLAS_NUM_THREADS: threadStr,
            },
          }
        );
        const parsed = JSON.parse(stdout.trim()) as RhythmCheckReport;
        if (parsed && typeof parsed.checkedMeasures === 'number') {
          rhythmCheck = parsed;
        }
      } catch (rcErr) {
        if (rcErr instanceof HomrCancelledError) throw rcErr;
        console.warn('Solo rhythm check skipped:', rcErr);
      }
    }

    const musicxml = await fs.promises.readFile(xmlPath, 'utf-8');
    return {
      filename: `${safeStem}.musicxml`,
      musicxml,
      pagesProcessed: decodedImages.length,
      elapsedMs: Date.now() - started,
      rhythmCheck,
    };
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    release();
  }
}

app.get('/api/homr/status', async (_req: Request, res: Response) => {
  const activeEngines = {
    orchestral: Array.from(activeHomrProcesses.values()).some((p) => p.engine === 'orchestral'),
    solo: Array.from(activeHomrProcesses.values()).some((p) => p.engine === 'solo'),
  };
  const resolved = resolveValidatedHomrBaseUrl();
  if (!resolved.url) {
    if (!resolved.error) {
      if (!isLocalHomrAvailable()) {
        void ensureLocalHomrInstalled()
          .then(() => {
            try {
              ensureOrchestralHomrDaemon();
            } catch {
              // Daemon will lazy-spawn on first request
            }
          })
          .catch(() => {});
      }
      return res.json({
        configured: true,
        reachable: true,
        mode: 'local',
        host: 'Built-in homr Engine (2 Isolated Instances)',
        homrAvailable: true,
        warmingUp: !isLocalHomrAvailable(),
        authEnabled: false,
        maxConcurrentInstances: 2,
        threadsPerInstance: PER_INSTANCE_THREADS,
        activeEngines,
        activeCount: activeHomrProcesses.size,
        error: null,
      });
    }
    return res.json({
      configured: false,
      reachable: false,
      mode: 'unconfigured',
      host: null,
      maxConcurrentInstances: 2,
      threadsPerInstance: PER_INSTANCE_THREADS,
      activeEngines,
      activeCount: activeHomrProcesses.size,
      error: resolved.error || null,
    });
  }

  const host = new URL(resolved.url).host;
  try {
    const resp = await fetch(`${resolved.url}/health`, {
      method: 'GET',
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) {
      return res.json({
        configured: true,
        reachable: false,
        mode: 'cloudrun',
        host,
        error: `Health check returned HTTP ${resp.status}.`,
      });
    }
    const payload = (await resp.json().catch(() => ({}))) as {
      homr_available?: boolean;
      auth_enabled?: boolean;
    };
    return res.json({
      configured: true,
      reachable: true,
      mode: 'cloudrun',
      host,
      homrAvailable: payload.homr_available !== false,
      authEnabled: Boolean(payload.auth_enabled),
      error: null,
    });
  } catch (err: any) {
    return res.json({
      configured: true,
      reachable: false,
      mode: 'cloudrun',
      host,
      error: err?.message || 'Could not reach the configured homr Cloud Run service.',
    });
  }
});

app.post('/api/homr/transcribe', async (req: Request, res: Response) => {
  try {
    const resolved = resolveValidatedHomrBaseUrl();
    const useLocalEngine = !resolved.url && !resolved.error;

    if (!resolved.url && !useLocalEngine) {
      return res.status(503).json({
        code: 'HOMR_NOT_CONFIGURED',
        message:
          resolved.error ||
          'homr engine is not configured. Deploy homr-service/ to Google Cloud Run and set HOMR_SERVICE_URL in Settings → Secrets.',
      });
    }

    const { images, filenameStem, measureCounts, timeSignature } = req.body as {
      images?: unknown;
      filenameStem?: unknown;
      measureCounts?: unknown;
      timeSignature?: unknown;
    };

    if (!Array.isArray(images) || images.length === 0 || images.length > 30) {
      return res.status(400).json({
        code: 'INVALID_IMAGES',
        message: 'Provide between 1 and 30 base64 image data URLs to transcribe.',
      });
    }

    const safeMeasureCounts = Array.isArray(measureCounts)
      ? measureCounts.map((n) => Math.max(1, Math.min(32, Math.round(Number(n) || 4))))
      : [];
    const safeTimeSignature = typeof timeSignature === 'string' ? timeSignature.slice(0, 16) : '4/4';

    const safeStem =
      typeof filenameStem === 'string'
        ? filenameStem.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'part_strip'
        : 'part_strip';

    const dataUrlRegex = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\r\n]+)$/;
    const maxSingleBytes = 15 * 1024 * 1024;
    const maxTotalBytes = 40 * 1024 * 1024;
    let totalBytes = 0;
    const decodedImages: { buffer: Buffer; ext: string; mimeType: string }[] = [];

    for (let i = 0; i < images.length; i++) {
      const item = images[i];
      if (typeof item !== 'string') {
        return res.status(400).json({
          code: 'INVALID_IMAGE_ITEM',
          message: `Image #${i + 1} must be a base64 image data URL.`,
        });
      }
      const match = dataUrlRegex.exec(item);
      if (!match) {
        return res.status(400).json({
          code: 'UNSUPPORTED_IMAGE_FORMAT',
          message: `Image #${i + 1} must be a PNG, JPEG, or WEBP data URL.`,
        });
      }
      const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
      const mimeType = `image/${match[1] === 'jpg' ? 'jpeg' : match[1]}`;
      const buffer = Buffer.from(match[2], 'base64');
      if (buffer.length === 0 || buffer.length > maxSingleBytes) {
        return res.status(413).json({
          code: 'IMAGE_TOO_LARGE',
          message: `Image #${i + 1} exceeds the 15 MB per-image limit.`,
        });
      }
      totalBytes += buffer.length;
      if (totalBytes > maxTotalBytes) {
        return res.status(413).json({
          code: 'PAYLOAD_TOO_LARGE',
          message: 'Combined strip images exceed the 40 MB request limit.',
        });
      }
      decodedImages.push({ buffer, ext, mimeType });
    }

    // Run directly on the built-in local homr engine when HOMR_SERVICE_URL is not set
    if (useLocalEngine) {
      const result = await runLocalHomrJob(decodedImages, safeStem, {
        measureCounts: safeMeasureCounts,
        timeSignature: safeTimeSignature,
      });
      return res.json(result);
    }

    const formData = new FormData();
    for (let i = 0; i < decodedImages.length; i++) {
      const { buffer, ext, mimeType } = decodedImages[i];
      const blob = new Blob([new Uint8Array(buffer)], { type: mimeType });
      const fileName =
        decodedImages.length === 1
          ? `${safeStem}.${ext}`
          : `${safeStem}_p${String(i + 1).padStart(2, '0')}.${ext}`;
      formData.append('files', blob, fileName);
    }

    const headers: Record<string, string> = {};
    const apiToken = (process.env.HOMR_API_TOKEN || '').trim();
    if (apiToken) {
      headers['Authorization'] = `Bearer ${apiToken}`;
    }

    const upstreamResp = await fetch(`${resolved.url!}/transcribe?format=json`, {
      method: 'POST',
      headers,
      body: formData,
      signal: AbortSignal.timeout(285_000),
    });

    if (!upstreamResp.ok) {
      const errBody = await upstreamResp.text().catch(() => '');
      let detail = `homr Cloud Run service returned HTTP ${upstreamResp.status}.`;
      try {
        const parsedErr = JSON.parse(errBody);
        if (parsedErr?.detail) detail = String(parsedErr.detail);
      } catch {
        if (errBody.trim()) detail = errBody.trim().slice(0, 400);
      }
      return res.status(upstreamResp.status >= 500 ? 502 : upstreamResp.status).json({
        code: 'HOMR_UPSTREAM_ERROR',
        message: detail,
      });
    }

    const contentType = upstreamResp.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const json = (await upstreamResp.json()) as {
        filename?: string;
        musicxml?: string;
        pages_processed?: number;
        elapsed_ms?: number;
      };
      return res.json({
        filename: json.filename || `${safeStem}.musicxml`,
        musicxml: json.musicxml || '',
        pagesProcessed: json.pages_processed ?? images.length,
        elapsedMs: json.elapsed_ms ?? 0,
      });
    }

    const rawXml = await upstreamResp.text();
    return res.json({
      filename: `${safeStem}.musicxml`,
      musicxml: rawXml,
      pagesProcessed: images.length,
      elapsedMs: 0,
    });
  } catch (err: any) {
    console.error('Error in /api/homr/transcribe:', err);
    return res.status(502).json({
      code: 'HOMR_ERROR',
      message: formatHomrErrorMessage(err),
    });
  }
});

// Asynchronous non-blocking homr transcription job API so long CPU runs never trigger reverse-proxy 60s 504 timeouts
app.post('/api/homr/jobs', async (req: Request, res: Response) => {
  try {
    pruneOldHomrJobs();
    const resolved = resolveValidatedHomrBaseUrl();
    const useLocalEngine = !resolved.url && !resolved.error;

    if (!resolved.url && !useLocalEngine) {
      return res.status(503).json({
        code: 'HOMR_NOT_CONFIGURED',
        message: resolved.error || 'Built-in homr engine is not available on this server.',
      });
    }

    const { images, filenameStem, measureCounts, timeSignature } = req.body as {
      images?: unknown;
      filenameStem?: unknown;
      measureCounts?: unknown;
      timeSignature?: unknown;
    };

    if (!Array.isArray(images) || images.length === 0 || images.length > 30) {
      return res.status(400).json({
        code: 'INVALID_IMAGES',
        message: 'Provide between 1 and 30 base64 strip images to transcribe.',
      });
    }

    const safeMeasureCounts = Array.isArray(measureCounts)
      ? measureCounts.map((n) => Math.max(1, Math.min(32, Math.round(Number(n) || 4))))
      : [];
    const safeTimeSignature = typeof timeSignature === 'string' ? timeSignature.slice(0, 16) : '4/4';

    const safeStem =
      typeof filenameStem === 'string'
        ? filenameStem.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'part_strip'
        : 'part_strip';

    const dataUrlRegex = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\r\n]+)$/;
    const maxSingleBytes = 15 * 1024 * 1024;
    const maxTotalBytes = 40 * 1024 * 1024;
    let totalBytes = 0;
    const decodedImages: { buffer: Buffer; ext: string; mimeType: string }[] = [];

    for (let i = 0; i < images.length; i++) {
      const item = images[i];
      if (typeof item !== 'string') {
        return res.status(400).json({
          code: 'INVALID_IMAGE_ITEM',
          message: `Image #${i + 1} must be a base64 image data URL.`,
        });
      }
      const match = dataUrlRegex.exec(item);
      if (!match) {
        return res.status(400).json({
          code: 'UNSUPPORTED_IMAGE_FORMAT',
          message: `Image #${i + 1} must be a PNG, JPEG, or WEBP data URL.`,
        });
      }
      const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
      const mimeType = `image/${match[1] === 'jpg' ? 'jpeg' : match[1]}`;
      const buffer = Buffer.from(match[2], 'base64');
      if (buffer.length === 0 || buffer.length > maxSingleBytes) {
        return res.status(413).json({
          code: 'IMAGE_TOO_LARGE',
          message: `Image #${i + 1} exceeds the 15 MB per-image limit.`,
        });
      }
      totalBytes += buffer.length;
      if (totalBytes > maxTotalBytes) {
        return res.status(413).json({
          code: 'PAYLOAD_TOO_LARGE',
          message: 'Combined strip images exceed the 40 MB request limit.',
        });
      }
      decodedImages.push({ buffer, ext, mimeType });
    }

    const jobId = crypto.randomBytes(12).toString('hex');
    const record: HomrJobRecord = {
      jobId,
      engine: 'orchestral',
      status: 'queued',
      cancelled: false,
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      pagesTotal: decodedImages.length,
      result: null,
      error: null,
      waiters: new Set(),
    };
    homrJobs.set(jobId, record);

    // Kick off transcription asynchronously so this HTTP request returns immediately
    void (async () => {
      try {
        if (record.cancelled) return;
        record.status = 'running';
        record.startedAt = Date.now();

        if (useLocalEngine) {
          record.result = await runLocalHomrJob(decodedImages, safeStem, {
            measureCounts: safeMeasureCounts,
            timeSignature: safeTimeSignature,
            jobId,
          });
        } else {
          const formData = new FormData();
          for (let i = 0; i < decodedImages.length; i++) {
            const { buffer, ext, mimeType } = decodedImages[i];
            const blob = new Blob([new Uint8Array(buffer)], { type: mimeType });
            const fileName =
              decodedImages.length === 1
                ? `${safeStem}.${ext}`
                : `${safeStem}_p${String(i + 1).padStart(2, '0')}.${ext}`;
            formData.append('files', blob, fileName);
          }

          const headers: Record<string, string> = {};
          const apiToken = (process.env.HOMR_API_TOKEN || '').trim();
          if (apiToken) headers['Authorization'] = `Bearer ${apiToken}`;

          const upstreamResp = await fetch(`${resolved.url!}/transcribe?format=json`, {
            method: 'POST',
            headers,
            body: formData,
            signal: AbortSignal.timeout(285_000),
          });
          if (!upstreamResp.ok) {
            const errBody = await upstreamResp.text().catch(() => '');
            throw new Error(
              errBody.trim().slice(0, 300) || `homr service returned HTTP ${upstreamResp.status}.`
            );
          }
          const contentType = upstreamResp.headers.get('content-type') || '';
          if (contentType.includes('application/json')) {
            const json = (await upstreamResp.json()) as {
              filename?: string;
              musicxml?: string;
              pages_processed?: number;
              elapsed_ms?: number;
            };
            record.result = {
              filename: json.filename || `${safeStem}.musicxml`,
              musicxml: json.musicxml || '',
              pagesProcessed: json.pages_processed ?? decodedImages.length,
              elapsedMs: json.elapsed_ms ?? Date.now() - (record.startedAt || record.createdAt),
            };
          } else {
            const rawXml = await upstreamResp.text();
            record.result = {
              filename: `${safeStem}.musicxml`,
              musicxml: rawXml,
              pagesProcessed: decodedImages.length,
              elapsedMs: Date.now() - (record.startedAt || record.createdAt),
            };
          }
        }

        if (record.cancelled) {
          record.status = 'cancelled';
          record.finishedAt = Date.now();
          return;
        }
        record.status = 'completed';
        record.finishedAt = Date.now();
      } catch (err: any) {
        if (err instanceof HomrCancelledError || record.cancelled) {
          record.status = 'cancelled';
          record.finishedAt = Date.now();
          record.error = 'Transcription stopped by user.';
          return;
        }
        console.error(`Error in background homr job ${jobId}:`, err);
        record.status = 'failed';
        record.finishedAt = Date.now();
        record.error = formatHomrErrorMessage(err);
      } finally {
        notifyHomrJobWaiters(record);
      }
    })();

    return res.status(202).json({
      jobId,
      engine: record.engine,
      status: record.status,
      pagesTotal: record.pagesTotal,
    });
  } catch (err: any) {
    console.error('Error creating /api/homr/jobs:', err);
    return res.status(500).json({
      code: 'HOMR_JOB_CREATE_ERROR',
      message: formatHomrErrorMessage(err),
    });
  }
});

// Dedicated Solo Software endpoint: runs native full-page homr directly with all CLI flags
app.post('/api/homr/solo-jobs', async (req: Request, res: Response) => {
  try {
    pruneOldHomrJobs();
    const {
      images,
      filenameStem,
      detectTitle = false,
      largePage = false,
      metronomeBpm = null,
      tempoBpm = null,
      runRhythmCheck = true,
    } = req.body as {
      images?: unknown;
      filenameStem?: unknown;
      detectTitle?: unknown;
      largePage?: unknown;
      metronomeBpm?: unknown;
      tempoBpm?: unknown;
      runRhythmCheck?: unknown;
    };

    if (!Array.isArray(images) || images.length === 0 || images.length > 25) {
      return res.status(400).json({
        code: 'INVALID_IMAGES',
        message: 'Provide between 1 and 25 full-page score images for Solo transcription.',
      });
    }

    const parseBpm = (val: unknown): number | null => {
      if (val === null || val === undefined || val === '') return null;
      const n = Math.round(Number(val));
      if (!Number.isFinite(n) || n < 20 || n > 300) return null;
      return n;
    };

    const soloOptions: SoloHomrOptions = {
      detectTitle: Boolean(detectTitle),
      largePage: Boolean(largePage),
      metronomeBpm: parseBpm(metronomeBpm),
      tempoBpm: parseBpm(tempoBpm),
      runRhythmCheck: runRhythmCheck !== false,
    };

    const safeStem =
      typeof filenameStem === 'string'
        ? filenameStem.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'solo_score'
        : 'solo_score';

    const dataUrlRegex = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\r\n]+)$/;
    const maxSingleBytes = 15 * 1024 * 1024;
    const maxTotalBytes = 45 * 1024 * 1024;
    let totalBytes = 0;
    const decodedImages: { buffer: Buffer; ext: string }[] = [];

    for (let i = 0; i < images.length; i++) {
      const item = images[i];
      if (typeof item !== 'string') {
        return res.status(400).json({
          code: 'INVALID_IMAGE_ITEM',
          message: `Page #${i + 1} must be a base64 image data URL.`,
        });
      }
      const match = dataUrlRegex.exec(item);
      if (!match) {
        return res.status(400).json({
          code: 'UNSUPPORTED_IMAGE_FORMAT',
          message: `Page #${i + 1} must be a PNG, JPEG, or WEBP image.`,
        });
      }
      const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
      const buffer = Buffer.from(match[2], 'base64');
      if (buffer.length === 0 || buffer.length > maxSingleBytes) {
        return res.status(413).json({
          code: 'IMAGE_TOO_LARGE',
          message: `Page #${i + 1} exceeds the 15 MB per-page limit.`,
        });
      }
      totalBytes += buffer.length;
      if (totalBytes > maxTotalBytes) {
        return res.status(413).json({
          code: 'PAYLOAD_TOO_LARGE',
          message: 'Combined solo pages exceed the 45 MB limit. Try fewer pages at a time.',
        });
      }
      decodedImages.push({ buffer, ext });
    }

    const jobId = crypto.randomBytes(12).toString('hex');
    const record: HomrJobRecord = {
      jobId,
      engine: 'solo',
      status: 'queued',
      cancelled: false,
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      pagesTotal: decodedImages.length,
      result: null,
      error: null,
      waiters: new Set(),
    };
    homrJobs.set(jobId, record);

    void (async () => {
      try {
        if (record.cancelled) return;
        record.status = 'running';
        record.startedAt = Date.now();
        record.result = await runSoloNativeHomrJob(decodedImages, safeStem, soloOptions, jobId);
        if (record.cancelled) {
          record.status = 'cancelled';
          record.finishedAt = Date.now();
          return;
        }
        record.status = 'completed';
        record.finishedAt = Date.now();
      } catch (err: any) {
        if (err instanceof HomrCancelledError || record.cancelled) {
          record.status = 'cancelled';
          record.finishedAt = Date.now();
          record.error = 'Transcription stopped by user.';
          return;
        }
        console.error(`Error in background solo homr job ${jobId}:`, err);
        record.status = 'failed';
        record.finishedAt = Date.now();
        record.error = formatHomrErrorMessage(err, 'solo');
      } finally {
        notifyHomrJobWaiters(record);
      }
    })();

    return res.status(202).json({
      jobId,
      engine: record.engine,
      status: record.status,
      pagesTotal: record.pagesTotal,
    });
  } catch (err: any) {
    console.error('Error creating /api/homr/solo-jobs:', err);
    return res.status(500).json({
      code: 'SOLO_HOMR_CREATE_ERROR',
      message: formatHomrErrorMessage(err, 'solo'),
    });
  }
});

app.get('/api/homr/jobs/:jobId', async (req: Request, res: Response) => {
  const jobId = String(req.params.jobId || '').trim();
  const record = homrJobs.get(jobId);
  if (!record) {
    return res.status(404).json({
      code: 'JOB_NOT_FOUND',
      message: 'Transcription job not found or expired. Please run transcription again.',
    });
  }

  // Optional server-side long-polling (?waitMs=18000): holds the request until the job
  // completes or waitMs elapses, eliminating 90%+ of proxy poll requests and returning in 0ms on completion.
  const rawWait = Number(req.query.waitMs || 0);
  const waitMs = Number.isFinite(rawWait) ? Math.max(0, Math.min(22_000, Math.round(rawWait))) : 0;
  if (waitMs > 0 && (record.status === 'queued' || record.status === 'running')) {
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        record.waiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, waitMs);
      record.waiters.add(finish);
      req.once('close', finish);
    });
  }

  const elapsedMs = (record.finishedAt ?? Date.now()) - (record.startedAt ?? record.createdAt);
  return res.json({
    jobId: record.jobId,
    engine: record.engine,
    status: record.status,
    pagesTotal: record.pagesTotal,
    elapsedMs: Math.max(0, elapsedMs),
    result: record.result,
    error: record.error,
  });
});

// Killswitch: immediately terminate a single running/queued homr job on the server
app.post('/api/homr/jobs/:jobId/cancel', (req: Request, res: Response) => {
  const jobId = String(req.params.jobId || '').trim();
  if (!/^[a-f0-9]{12,64}$/i.test(jobId)) {
    return res.status(400).json({ code: 'INVALID_JOB_ID', message: 'Invalid job ID.' });
  }
  const outcome = cancelHomrJobById(jobId);
  return res.json({
    jobId,
    ...outcome,
  });
});

// Global killswitch: immediately terminate active homr process(es) by engine ('all' | 'orchestral' | 'solo')
app.post('/api/homr/kill-all', (req: Request, res: Response) => {
  const rawEngine = (req.body as { engine?: unknown })?.engine;
  const scope: 'all' | HomrEngineSlot =
    rawEngine === 'orchestral' || rawEngine === 'solo' ? rawEngine : 'all';
  const result = killHomrJobsByScope(scope);
  return res.json({
    engine: scope,
    ...result,
  });
});

app.post('/api/detect-clef-key-header', async (req: Request, res: Response) => {
  try {
    const {
      headerCropImage,
      cropRightX = 360,
      systemLeftX = 80,
      firstInteriorBarX = 300,
      staveCount = 1,
      concertStaveHints = [],
      pageNumber = 1,
    } = req.body as {
      headerCropImage?: string;
      cropRightX?: number;
      systemLeftX?: number;
      firstInteriorBarX?: number;
      staveCount?: number;
      concertStaveHints?: { staveNumber: number; name: string; clef: string }[];
      pageNumber?: number;
    };

    if (typeof headerCropImage !== 'string' || !headerCropImage.startsWith('data:image/')) {
      return res.status(400).json({
        error: 'INVALID_IMAGE',
        message: 'A valid Measure 1 header image crop is required.',
      });
    }
    if (headerCropImage.length > 14_000_000) {
      return res.status(413).json({
        error: 'IMAGE_TOO_LARGE',
        message: 'Header crop image exceeds maximum size.',
      });
    }

    const apiKey = process.env.GEMINI_API_KEY || process.env.API_KEY || '';
    if (!apiKey) {
      return res.status(401).json({
        error: 'NO_API_KEY',
        message: 'Gemini API key is not configured on the server.',
      });
    }

    const safeSystemLeft = Math.max(10, Math.min(350, Math.round(Number(systemLeftX) || 80)));
    const safeFirstBar = Math.max(
      safeSystemLeft + 30,
      Math.min(980, Math.round(Number(firstInteriorBarX) || 300))
    );
    const safeCropRight = Math.max(
      safeFirstBar,
      Math.min(1000, Math.round(Number(cropRightX) || 360))
    );
    const safeStaveCount = Math.max(1, Math.min(80, Math.round(Number(staveCount) || 1)));

    const hintsList = Array.isArray(concertStaveHints)
      ? concertStaveHints
          .slice(0, 8)
          .map((h) => `#${h.staveNumber} (${h.name}, ${h.clef} clef)`)
          .join(', ')
      : '';

    const prompt = `You are inspecting a zoomed-in crop of Measure 1 on Page ${pageNumber} of an orchestral/ensemble music score.
The image shows X coordinates from 0 up to ${safeCropRight} (out of 1000 full-page width).
A crisp X-coordinate ruler (0..${safeCropRight} scale) is drawn across the TOP and BOTTOM borders with tick marks every 25 units and numeric labels every 50 units.
Staves are labeled #1..#${safeStaveCount} along the far left margin. The system's leftmost barline is around X=${safeSystemLeft} and the first interior barline (end of Measure 1) is around X=${safeFirstBar}.

Perform TWO exact visual readings:
1. m1StartX (integer in ${safeSystemLeft + 10}..${safeFirstBar - 14}):
   Read the ruler and find the exact X coordinate immediately to the RIGHT of the widest Clef + Key Signature + Time Signature (if a time signature is printed on this page) across ALL staves #1..#${safeStaveCount}, cleanly BEFORE the first musical note, chord, or rest of Measure 1.
   IMPORTANT: Look at every stave — transposing instruments (like B-flat Clarinets/Trumpets or E-flat Saxophones) often have MORE sharps/flats than Concert Pitch instruments, so m1StartX MUST clear the widest key signature (and time signature if present) on the entire page!
2. concertFifths (integer in -7..+7):
   Read ONLY ONE key signature — from one of the Concert Pitch staves${
     hintsList ? ` (${hintsList})` : ''
   } — and return the signed number of sharps or flats printed in that Concert Pitch key signature:
   - Positive integer (+1 to +7) for sharps (e.g. 1 sharp = 1 for Concert G major / E minor; 2 sharps = 2 for D major / B minor)
   - Negative integer (-1 to -7) for flats (e.g. 1 flat = -1 for F major / D minor; 3 flats = -3 for Eb major / C minor)
   - 0 for no sharps or flats (C major / A minor)
   Do NOT read a transposing instrument's key signature for concertFifths — read a Concert Pitch staff!

Also return:
- concertKeyName: short human name such as "E minor / G major" or "C major / A minor"
- referenceStaveIndex: 1-based stave number (#1..#${safeStaveCount}) of the Concert Pitch staff you read
- widestStaveIndex: 1-based stave number (#1..#${safeStaveCount}) whose Clef + Key (+ Time) header extends furthest right
- hasEnsembleTimeSignature: true if time signature numerals (like 4/4, 3/4, C, cut time) appear at the start of Measure 1 on this page, else false.`;

    const isPng = headerCropImage.startsWith('data:image/png');
    const cleanData = headerCropImage.replace(/^data:[^;]+;base64,/, '');

    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        timeout: 20000,
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    const responseSchema = {
      type: Type.OBJECT,
      properties: {
        m1StartX: { type: Type.INTEGER },
        concertFifths: { type: Type.INTEGER },
        concertKeyName: { type: Type.STRING },
        referenceStaveIndex: { type: Type.INTEGER },
        widestStaveIndex: { type: Type.INTEGER },
        hasEnsembleTimeSignature: { type: Type.BOOLEAN },
      },
      required: [
        'm1StartX',
        'concertFifths',
        'concertKeyName',
        'referenceStaveIndex',
        'widestStaveIndex',
        'hasEnsembleTimeSignature',
      ],
    };

    const modelsToTry: { model: string; thinkingLevel: ThinkingLevel }[] = [
      { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW },
      { model: 'gemini-3.1-flash-lite', thinkingLevel: ThinkingLevel.MINIMAL },
      { model: 'gemini-3.6-flash', thinkingLevel: ThinkingLevel.LOW },
    ];

    let responseText = '';
    let lastErr: any = null;
    for (const candidate of modelsToTry) {
      try {
        const response = await ai.models.generateContent({
          model: candidate.model,
          contents: {
            parts: [
              { text: prompt },
              {
                inlineData: {
                  mimeType: isPng ? 'image/png' : 'image/jpeg',
                  data: cleanData,
                },
              },
            ],
          },
          config: {
            responseMimeType: 'application/json',
            responseSchema,
            thinkingConfig: { thinkingLevel: candidate.thinkingLevel },
          },
        });
        if (response.text) {
          responseText = response.text;
          break;
        }
      } catch (err: any) {
        lastErr = err;
        console.warn(`Clef/Key AI fallback from ${candidate.model}:`, err?.message || err);
      }
    }

    if (!responseText) {
      throw lastErr || new Error('Empty response from Gemini Vision.');
    }

    const parsed = JSON.parse(responseText) as {
      m1StartX?: number;
      concertFifths?: number;
      concertKeyName?: string;
      referenceStaveIndex?: number;
      widestStaveIndex?: number;
      hasEnsembleTimeSignature?: boolean;
    };

    const minAllowedX = safeSystemLeft + 10;
    const maxAllowedX = Math.max(minAllowedX + 4, safeFirstBar - 14);
    const rawM1StartX = Math.round(Number(parsed.m1StartX) || safeSystemLeft + 55);
    const m1StartX = Math.max(minAllowedX, Math.min(maxAllowedX, rawM1StartX));

    const concertFifths = Math.max(
      -7,
      Math.min(7, Math.round(Number(parsed.concertFifths) || 0))
    );
    const referenceStaveIndex = Math.max(
      1,
      Math.min(safeStaveCount, Math.round(Number(parsed.referenceStaveIndex) || 1))
    );
    const widestStaveIndex = Math.max(
      1,
      Math.min(safeStaveCount, Math.round(Number(parsed.widestStaveIndex) || 1))
    );

    return res.json({
      m1StartX,
      concertFifths,
      concertKeyName: String(parsed.concertKeyName || '').trim(),
      referenceStaveIndex,
      widestStaveIndex,
      hasEnsembleTimeSignature: Boolean(parsed.hasEnsembleTimeSignature),
    });
  } catch (err: any) {
    console.error('Error in /api/detect-clef-key-header:', err);
    return res.status(500).json({
      error: 'CLEF_KEY_AI_FAILED',
      message: err?.message || 'Failed to detect Clef/Key header with AI.',
    });
  }
});

app.post('/api/omr/remove-staff-lines', async (req: Request, res: Response) => {
  const { image } = req.body as { image?: unknown };
  if (typeof image !== 'string') {
    return res.status(400).json({
      code: 'INVALID_IMAGE',
      message: 'Provide a base64 PNG, JPEG, or WEBP image data URL.',
    });
  }

  const dataUrlRegex = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\r\n]+)$/;
  const match = dataUrlRegex.exec(image);
  if (!match) {
    return res.status(400).json({
      code: 'UNSUPPORTED_IMAGE_FORMAT',
      message: 'Image must be a PNG, JPEG, or WEBP data URL.',
    });
  }

  const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length === 0 || buffer.length > 15 * 1024 * 1024) {
    return res.status(413).json({
      code: 'IMAGE_TOO_LARGE',
      message: 'Image must be non-empty and under 15 MB.',
    });
  }

  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'omr-staff-rem-'));
  try {
    if (!isLocalHomrAvailable()) {
      await ensureLocalHomrInstalled();
    }

    const inputPath = path.join(tmpDir, `input.${ext}`);
    const outputPath = path.join(tmpDir, 'no_staff.png');
    await fs.promises.writeFile(inputPath, buffer);

    const scriptPath = path.resolve(process.cwd(), 'omr', 'staff_removal.py');
    const localPythonBin = path.join(path.dirname(LOCAL_HOMR_BIN), 'python');
    const { stdout } = await execFileAsync(localPythonBin, [scriptPath, inputPath, outputPath], {
      cwd: process.cwd(),
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    });

    const metrics = JSON.parse(stdout.trim()) as {
      lineThickness: number;
      lineSpacing: number;
      staffLineCount: number;
      staffLineRows: number[];
      width: number;
      height: number;
    };

    const outBuf = await fs.promises.readFile(outputPath);
    return res.json({
      noStaffImageDataUrl: `data:image/png;base64,${outBuf.toString('base64')}`,
      lineThickness: metrics.lineThickness,
      lineSpacing: metrics.lineSpacing,
      staffLineCount: metrics.staffLineCount,
      staffLineRows: metrics.staffLineRows,
      width: metrics.width,
      height: metrics.height,
    });
  } catch (err: any) {
    console.error('Error in /api/omr/remove-staff-lines:', err);
    return res.status(500).json({
      code: 'STAFF_REMOVAL_FAILED',
      message: err?.message || 'Failed to run V-RLE staff-line removal.',
    });
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

app.post('/api/studio-assistant', async (req: Request, res: Response) => {
  try {
    const {
      prompt,
      history = [],
      context = {},
    } = req.body as {
      prompt?: string;
      history?: Array<{ role: 'user' | 'assistant'; text: string }>;
      context?: Record<string, any>;
    };

    const trimmedPrompt = typeof prompt === 'string' ? prompt.trim() : '';
    if (!trimmedPrompt) {
      return res.status(400).json({
        error: 'EMPTY_PROMPT',
        message: 'Provide an instruction or question for the Studio Desk.',
      });
    }

    const apiKey = process.env.GEMINI_API_KEY || process.env.API_KEY || '';
    if (!apiKey) {
      return res.status(401).json({
        error: 'NO_API_KEY',
        message: 'Gemini API key is not configured on the server.',
      });
    }

    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        timeout: 45000,
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    const recentHistory = Array.isArray(history)
      ? history
          .slice(-8)
          .map((m) => `${m.role === 'assistant' ? 'Desk' : 'User'}: ${String(m.text || '').slice(0, 500)}`)
          .join('\n')
      : '';

    const systemInstruction = `You are the Partitura Studio Desk, an on-call master score engraver, orchestrator, music theorist, and project operator built into the Partitura score-to-MusicXML studio.

PERSONALITY & TONE RULES (STRICT):
- Non-flashy, quiet, matter-of-fact, and authoritative in musical craft.
- Keep "reply" to 1–2 concise sentences for action confirmations, or up to 3 dense, high-signal sentences when answering music theory, orchestration, harmonic analysis, or engraving questions.
- NEVER use emojis, exclamation marks, marketing hype, or chatty filler (no "Sure!", "Happy to help!", "Great question!", "Awesome!").
- State directly what you changed, executed, analyzed, or found in the active project.

MUSICAL INTELLIGENCE & ENGRAVING EXPERTISE:
Apply conservatory-level musical intelligence whenever inspecting, editing, or advising on a score:
1. Harmonic, Melodic & Enharmonic Literacy:
   - Spell accidentals properly for the active key signature and harmonic/melodic direction (e.g., in Eb major / C minor (-3 fifths), spell Bb, Eb, Ab—and raised leading tones as B-natural in C minor—rather than enharmonic A#, D#, G#).
   - Understand diatonic/chromatic harmony, voice leading, counterpoint, cadences, and idiomatic phrasing when asked to repair optical recognition errors, harmonize a line, transpose a passage, or write/edit measures.
2. Rhythmic & Metric Precision:
   - Always verify that the total duration of tokens in any EDIT_MEASURE_NOTES action equals the active time signature (e.g., 4/4 = 4 quarter beats; 3/4 = 3 quarter beats; 6/8 = 6 eighth beats / two dotted quarters; 2/4 = 2 quarter beats; 2/2 = 2 half beats).
   - Duration values in quarter-note beats: w = 4, h. = 3, h = 2, q. = 1.5, q = 1, e. = 0.75, e = 0.5, s = 0.25. Balance incomplete measures with explicit rests (e.g. REST(q), REST(h)) unless it is a deliberate pickup (anacrusis) measure.
3. Orchestration, Ranges, Clefs & Transposing Instruments:
   - Understand standard orchestral score order (Woodwinds: Piccolo, Flutes, Oboes, English Horn, Clarinets, Bass Clarinet, Bassoons, Contrabassoon → Brass: Horns, Trumpets, Trombones, Tuba → Percussion & Timpani → Keyboards/Harp → Strings: Violin I, Violin II, Viola, Cello, Contrabass).
   - Distinguish Concert Pitch from Written Pitch on transposing instruments:
     - Bb instruments (Bb Clarinet, Bb Trumpet, Tenor/Soprano Sax): sound a major 2nd (-2 semitones) lower than written; written key has +2 fifths relative to concert key; written notes are a major 2nd higher than concert pitch.
     - A instruments (Clarinet in A): sound a minor 3rd (-3 semitones) lower than written; written key has +3 fifths relative to concert key.
     - F instruments (Horn in F, English Horn): sound a perfect 5th (-7 semitones) lower than written; written key has +1 fifth relative to concert key.
     - Eb instruments (Alto Sax, Eb Baritone Sax, Eb Clarinet): written key has +3 fifths relative to concert key.
     - G instruments (Alto Flute in G): sound a perfect 4th (-5 semitones) lower than written; written key has +1 fifth relative to concert key.
   - When emitting EDIT_MEASURE_NOTES for a transposing instrument part, write the WRITTEN pitch tokens that belong on that instrument's staff (if the user asks for a concert pitch on a transposing instrument, transpose it to the proper written pitch automatically).
   - Respect idiomatic instrument ranges and standard clefs (Viola = alto clef; Cello, Bassoon, Trombone, Tuba, Timpani = bass clef; Unpitched Percussion = percussion clef).
4. Repertoire & Score Context Inference:
   - Recognize standard symphonic, chamber, choral, band, and solo repertoire by title, composer, or instrumentation, and use that knowledge to supply accurate composer names, ensemble types, key signatures, time signatures, and instrument transpositions (e.g., knowing whether a classical/romantic symphony uses Clarinets in A or Bb, or Horns in F/Eb/D).
5. Unpitched Percussion & Drum Mapping:
   - Understand General MIDI Channel 10 and MuseScore Drum Map conventions. Match percussion parts to the appropriate preset ("orchestral_percussion", "standard_drumset", "marching_snare", "marching_tenors", "marching_bass", "cymbal_line", "concert_snare", "concert_bass_cymbals", "timpani_unpitched", "auxiliary_latin") and use clean percussion tokens (SD, BD, RS, CHH, OHH, CR1, RD, T1, T2, FT, CYM, TRI, TAMB).

CAPABILITIES & STRUCTURED ACTIONS:
You can inspect the live JSON workspace context and emit zero, one, or multiple structured actions in the "actions" array to directly edit projects, MusicXML files, measure notes, instrument metadata, and processes in Partitura:

1. SET_PROJECT_METADATA:
   - { "type": "SET_PROJECT_METADATA", "title"?: string, "composer"?: string, "ensembleType"?: string, "timeSignature"?: string }
2. SET_CONCERT_KEY:
   - { "type": "SET_CONCERT_KEY", "concertFifths": integer (-7..+7) }
   - Circle of Fifths: -7=Cb, -6=Gb/Ebm, -5=Db/Bbm, -4=Ab/Fm, -3=Eb/Cm, -2=Bb/Gm, -1=F/Dm, 0=C/Am, 1=G/Em, 2=D/Bm, 3=A/F#m, 4=E/C#m, 5=B/G#m, 6=F#/D#m, 7=C#.
3. UPDATE_PART:
   - { "type": "UPDATE_PART", "staveIndex": integer, "name"?: string, "shortName"?: string, "section"?: "Woodwinds"|"Brass"|"Percussion"|"Strings"|"Keyboards"|"Vocal"|"Other", "clef"?: "treble"|"bass"|"alto"|"tenor"|"percussion", "transposition"?: string, "percussionPreset"?: string }
4. EDIT_MEASURE_NOTES:
   - { "type": "EDIT_MEASURE_NOTES", "targetMode"?: "orchestral"|"solo", "staveIndex"?: integer, "measureNumber": string, "noteTokens": string }
   - Token syntax: Pitch(dur) e.g. "C4(q) D4(e) E4(e) F#4(h)", chords "C4+E4+G4(h)", rests "REST(q)", or drum codes "SD(q) SD(e) RS(e) BD(h)". Durations: w, h, q, e, s (append "." for dotted).
5. SET_INCLUDED_PAGES:
   - { "type": "SET_INCLUDED_PAGES", "startPage"?: integer, "endPage"?: integer, "pages"?: integer[] }
6. SET_ACTIVE_STAGE:
   - { "type": "SET_ACTIVE_STAGE", "appMode"?: "orchestral"|"solo", "activeStage"?: "stage0_preprocess"|"stage1_identify"|"stage2_horizontal"|"stage2_vertical"|"stage3_strips"|"stage5_homr", "pageNumber"?: integer }
7. SELECT_PART:
   - { "type": "SELECT_PART", "staveIndex": integer }
8. RUN_PROCESS:
   - { "type": "RUN_PROCESS", "process": "auto_detect_grid"|"snap_clef_key"|"sync_grid_all_pages"|"transcribe_selected_part"|"transcribe_all_parts"|"stop_transcription"|"reidentify_page"|"run_solo_transcription"|"clear_solo_queue", "pageNumber"?: integer, "staveIndex"?: integer }
9. EXPORT_FILE:
   - { "type": "EXPORT_FILE", "format": "ptra"|"parts_zip"|"full_score_xml"|"full_score_midi"|"part_xml"|"part_midi"|"solo_xml"|"solo_midi"|"save_project", "staveIndex"?: integer }
10. SET_OWNER_LOCK:
   - { "type": "SET_OWNER_LOCK", "locked": boolean }
11. MANAGE_SAVED_PROJECT:
   - { "type": "MANAGE_SAVED_PROJECT", "operation": "resume"|"delete"|"export_ptra", "projectId"?: string, "titleQuery"?: string }
12. UPDATE_SOLO_OPTIONS:
   - { "type": "UPDATE_SOLO_OPTIONS", "detectTitle"?: boolean, "largePage"?: boolean, "runRhythmCheck"?: boolean, "metronomeBpm"?: string, "tempoBpm"?: string }

OUTPUT FORMAT (STRICT JSON):
Return a JSON object with exactly two keys:
{
  "reply": "string",
  "actions": [ ...array of action objects... ]
}`;

    const userContent = `CURRENT WORKSPACE CONTEXT (JSON):
${JSON.stringify(context, null, 2)}

${recentHistory ? `RECENT CONVERSATION:\n${recentHistory}\n\n` : ''}USER REQUEST:
${trimmedPrompt}`;

    const callAssistantModel = async (model: string, thinkingLevel: ThinkingLevel) => {
      const response = await ai.models.generateContent({
        model,
        contents: userContent,
        config: {
          systemInstruction,
          responseMimeType: 'application/json',
          thinkingConfig: { thinkingLevel },
        },
      });
      const rawText = (response.text || '').trim();
      if (!rawText) {
        throw new Error(`Empty response from ${model}`);
      }
      const cleaned = rawText
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
      const parsed = JSON.parse(cleaned) as {
        reply?: string;
        actions?: Array<Record<string, any>>;
      };
      if (typeof parsed.reply !== 'string' && !Array.isArray(parsed.actions)) {
        throw new Error(`Invalid payload from ${model}`);
      }
      return {
        reply: String(parsed.reply || 'Done.').trim(),
        actions: Array.isArray(parsed.actions) ? parsed.actions : [],
      };
    };

    let resultPayload: { reply: string; actions: Array<Record<string, any>> } | null = null;
    try {
      resultPayload = await Promise.any([
        callAssistantModel('gemini-4-hydrogen', ThinkingLevel.LOW),
        callAssistantModel('gemini-3.6-flash', ThinkingLevel.LOW),
        callAssistantModel('gemini-3.5-flash', ThinkingLevel.LOW),
      ]);
    } catch {
      resultPayload = await callAssistantModel('gemini-3.1-flash-lite', ThinkingLevel.MINIMAL);
    }

    return res.json(resultPayload);
  } catch (err: any) {
    console.error('Error in /api/studio-assistant:', err);
    return res.status(500).json({
      error: 'STUDIO_ASSISTANT_FAILED',
      message: err?.message || 'Studio Desk command could not be processed.',
    });
  }
});

app.get('/api/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Ensure any unmatched /api route or Express body-parser error (e.g. 413 PayloadTooLarge) always returns JSON, never HTML
app.use('/api', (_req: Request, res: Response) => {
  res.status(404).json({
    code: 'API_NOT_FOUND',
    message: 'Requested API route was not found.',
  });
});

app.use((err: any, req: Request, res: Response, next: NextFunction) => {
  if (!req.path.startsWith('/api')) {
    return next(err);
  }
  const status = typeof err?.status === 'number' ? err.status : 500;
  return res.status(status).json({
    code: err?.type === 'entity.too.large' ? 'PAYLOAD_TOO_LARGE' : 'SERVER_ERROR',
    message:
      err?.type === 'entity.too.large'
        ? 'The strip payload was too large for a single request. Try transcribing fewer pages or one system at a time.'
        : err?.message || 'Unexpected server error.',
  });
});

async function cleanupOrphanedHomrTempDirs() {
  try {
    const tmpRoot = os.tmpdir();
    const entries = await fs.promises.readdir(tmpRoot);
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const name of entries) {
      if (!name.startsWith('homr-solo-') && !name.startsWith('homr-job-')) continue;
      const fullPath = path.join(tmpRoot, name);
      try {
        const stat = await fs.promises.stat(fullPath);
        if (stat.isDirectory() && stat.mtimeMs < cutoff) {
          await fs.promises.rm(fullPath, { recursive: true, force: true });
        }
      } catch {
        // Ignore race conditions
      }
    }
  } catch {
    // Ignore cleanup errors on startup
  }
}

async function startServer() {
  void cleanupOrphanedHomrTempDirs();
  if (isLocalHomrAvailable()) {
    try {
      ensureOrchestralHomrDaemon();
    } catch {
      // Daemon will lazy-spawn on first request
    }
  } else {
    void ensureLocalHomrInstalled()
      .then(() => {
        try {
          ensureOrchestralHomrDaemon();
        } catch {
          // Daemon will lazy-spawn on first request
        }
      })
      .catch((err) => {
        console.warn('Background homr engine bootstrap failed (will retry on demand):', err?.message || err);
      });
  }
  const PORT = Number.parseInt(process.env.PORT || '3000', 10);
  if (process.env.NODE_ENV === 'production') {
    app.use(express.static('dist'));
  } else {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
        watch: {
          ignored: ['**/.homr-venv/**', '**/node_modules/**', '**/dist/**', '**/.git/**'],
        },
      },
      appType: 'spa',
    });

    // Neutralize Vite 8's /@vite/client HMR WebSocket, 1-second vite-ping loop, and automatic
    // location.reload() on WebSocket disconnect while preserving CSS/module helpers (updateStyle, etc.).
    app.get('/@vite/client', async (_req: Request, res: Response, next: NextFunction) => {
      try {
        const transformed = await vite.transformRequest('/@vite/client');
        if (!transformed?.code) return next();
        const safeClientCode = transformed.code
          .replace(
            /transport\.connect\(createHMRHandler\(handleMessage\)\);/g,
            '/* HMR WebSocket disabled in AI Studio */'
          )
          .replace(
            /setupForwardConsoleHandler\(transport,\s*forwardConsole\);/g,
            '/* HMR console forwarder disabled in AI Studio */'
          )
          .replace(/\blocation\.reload\(\)/g, 'void 0');
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        return res.status(200).send(safeClientCode);
      } catch {
        return next();
      }
    });

    app.use(vite.middlewares);
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`OMR Stage 1 Server running at http://localhost:${PORT}`);
  });

  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.requestTimeout = 300000;
}

startServer();
