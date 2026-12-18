/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `.ptra` (Partitura Project Archive) Serializer, Deserializer, and Owner Lock Engine.
 *
 * Packages an entire Orchestral Studio or Solo Software project into a portable `.ptra` file:
 * - Source PDF / score page images (`source/`)
 * - Complete workspace state, stave dividers, vertical barlines, Concert Key, and percussion presets (`workspace/project.json`)
 * - Exported Full Score and individual part `.musicxml`, `.raw.musicxml`, and `.mid` files (`exports/`)
 * - Human-readable measure-by-measure text note previews and rhythm-check reports (`note_previews/`)
 * - Optional In-App Owner Lock (`lockedToOwner: true`): Encrypts the inner archive payload using Web Crypto
 *   AES-256-GCM (`PBKDF2-SHA256`) bound to the owner's authenticated Firebase Google Account UID so only
 *   the owner can unlock and open the `.ptra` file inside Partitura.
 */

import JSZip from 'jszip';
import {
  SavedOrchestralProjectRecord,
  SavedSoloDraftRecord,
} from './projectStorage';
import { musicXmlToMidiBytes } from './musicXmlToMidi';
import { summarizeMusicXml, MusicXmlSummary } from './musicXmlSummary';
import { formatFifthsLabel } from './keyTransposition';

export interface PtraEncryptionSpec {
  algorithm: 'AES-256-GCM';
  kdf: 'PBKDF2-SHA256';
  iterations: number;
  saltBase64: string;
  ivBase64: string;
}

export interface PtraAccessControl {
  lockedToOwner: boolean;
  ownerUidHash?: string;
  ownerEmailHint?: string;
  ownerDisplayNameHint?: string;
  encryption?: PtraEncryptionSpec;
}

export interface PtraManifest {
  format: 'partitura-ptra';
  version: 1;
  mode: 'orchestral' | 'solo';
  exportedAt: string;
  title: string;
  composer: string;
  pageCount: number;
  partsCount: number;
  transcribedPartsCount: number;
  accessControl: PtraAccessControl;
}

export interface PtraOwnerUser {
  uid: string;
  email?: string | null;
  displayName?: string | null;
}

export interface PtraOrchestralExportInput {
  record: SavedOrchestralProjectRecord;
  fullScore?: {
    filename: string;
    musicxml: string;
  } | null;
  systemStrips?: any[];
  lockedToOwner?: boolean;
  ownerUser?: PtraOwnerUser | null;
}

export interface PtraSoloExportInput {
  draft: Omit<SavedSoloDraftRecord, 'id'>;
  title?: string;
  lockedToOwner?: boolean;
  ownerUser?: PtraOwnerUser | null;
}

export type PtraImportResult =
  | {
      mode: 'orchestral';
      manifest: PtraManifest;
      title: string;
      ownerEmailHint?: string;
      record: SavedOrchestralProjectRecord;
      lockedToOwner: boolean;
    }
  | {
      mode: 'solo';
      manifest: PtraManifest;
      title: string;
      ownerEmailHint?: string;
      draft: Omit<SavedSoloDraftRecord, 'id'>;
      lockedToOwner: boolean;
    };

function sanitizeFileSegment(raw: string, fallback: string): string {
  const cleaned = String(raw || '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 64);
  return cleaned || fallback;
}

export function maskEmailHint(email?: string | null): string {
  const raw = String(email || '').trim();
  const atIdx = raw.indexOf('@');
  if (atIdx <= 0) return 'Owner Google Account';
  const local = raw.slice(0, atIdx);
  const domain = raw.slice(atIdx + 1);
  if (local.length <= 2) {
    return `${local[0] || '*'}***@${domain}`;
  }
  return `${local.slice(0, 2)}***${local.slice(-1)}@${domain}`;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToUint8(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function sha256Hex(text: string): Promise<string> {
  const encoded = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest('SHA-256', encoded);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function deriveOwnerAesKey(
  ownerUid: string,
  saltBytes: Uint8Array,
  iterations = 100000
): Promise<CryptoKey> {
  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(`partitura-ptra-owner-lock::${ownerUid}`),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );

  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltBytes as unknown as BufferSource,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encryptPayloadBytesForOwner(
  plainBytes: Uint8Array,
  ownerUid: string
): Promise<{
  ciphertextBytes: Uint8Array;
  encryption: PtraEncryptionSpec;
}> {
  const saltBytes = crypto.getRandomValues(new Uint8Array(16));
  const ivBytes = crypto.getRandomValues(new Uint8Array(12));
  const iterations = 100000;
  const key = await deriveOwnerAesKey(ownerUid, saltBytes, iterations);

  const encryptedBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: ivBytes as unknown as BufferSource },
    key,
    plainBytes as unknown as BufferSource
  );

  return {
    ciphertextBytes: new Uint8Array(encryptedBuf),
    encryption: {
      algorithm: 'AES-256-GCM',
      kdf: 'PBKDF2-SHA256',
      iterations,
      saltBase64: uint8ToBase64(saltBytes),
      ivBase64: uint8ToBase64(ivBytes),
    },
  };
}

async function decryptPayloadBytesForOwner(
  ciphertextBytes: Uint8Array,
  ownerUid: string,
  encryption: PtraEncryptionSpec
): Promise<Uint8Array> {
  const saltBytes = base64ToUint8(encryption.saltBase64);
  const ivBytes = base64ToUint8(encryption.ivBase64);
  const key = await deriveOwnerAesKey(ownerUid, saltBytes, encryption.iterations || 100000);

  const decryptedBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: ivBytes as unknown as BufferSource },
    key,
    ciphertextBytes as unknown as BufferSource
  );
  return new Uint8Array(decryptedBuf);
}

function buildPartNotePreviewText(
  partHeader: {
    staveIndex?: number;
    name: string;
    shortName?: string;
    clef?: string;
    transposition?: string;
    percussionPreset?: string;
  },
  summary: MusicXmlSummary,
  rhythmCheck?: {
    checkedMeasures: number;
    balancedMeasures: number;
    edits: { measure: number; summary: string }[];
    warnings: { measure: number; summary: string }[];
  }
): string {
  const lines: string[] = [
    `Partitura Measure-by-Measure Note Preview`,
    `=========================================`,
    `Part: ${partHeader.name}${partHeader.shortName ? ` (${partHeader.shortName})` : ''}`,
    `Clef: ${summary.clefLabel} | Written Key: ${summary.keyLabel} | Time: ${summary.timeSignature}`,
    `Transposition: ${summary.transposeLabel}`,
    summary.isUnpitched
      ? `Notation Mode: Unpitched Percussion (MuseScore Preset: ${summary.percussionPresetId || partHeader.percussionPreset || 'mixed-percussion'})`
      : `Notation Mode: Pitched Instrument`,
    `Measures: ${summary.measureCount} | Notes: ${summary.noteCount} | Rests: ${summary.restCount}`,
    ``,
  ];

  if (rhythmCheck && rhythmCheck.checkedMeasures > 0) {
    lines.push(
      `Rhythm Check: ${rhythmCheck.balancedMeasures}/${rhythmCheck.checkedMeasures} measures balanced`
    );
    for (const ed of rhythmCheck.edits || []) {
      lines.push(`  [Auto-Normalized M.${ed.measure}] ${ed.summary}`);
    }
    for (const wn of rhythmCheck.warnings || []) {
      lines.push(`  [Warning M.${wn.measure}] ${wn.summary}`);
    }
    lines.push(``);
  }

  lines.push(`Measures (Primary Readout):`);
  for (const m of summary.measures) {
    const tokenLine = m.tokens.length > 0 ? m.tokens.join(' ') : 'Rest';
    lines.push(`  M.${String(m.number).padStart(3, ' ')}: ${tokenLine}`);
    if (
      m.concertTokens &&
      m.concertTokens.length > 0 &&
      m.concertTokens.join(' ') !== tokenLine
    ) {
      const secondaryLabel = summary.isUnpitched ? 'Staff Pos' : 'Concert  ';
      lines.push(
        `         (${secondaryLabel}: ${m.concertTokens.join(' ')})`
      );
    }
  }

  return lines.join('\n') + '\n';
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * Exports an Orchestral Studio project as a `.ptra` archive and triggers browser download.
 */
export async function exportOrchestralPtraArchive(
  input: PtraOrchestralExportInput
): Promise<{ filename: string; fileName: string; fileCount: number; lockedToOwner: boolean }> {
  const { record, fullScore, lockedToOwner = false, ownerUser } = input;
  if (lockedToOwner && (!ownerUser || !ownerUser.uid)) {
    throw new Error(
      'Please sign in with your Google Account first to lock a .ptra file to your owner account.'
    );
  }

  const contentZip = new JSZip();
  const safeTitle = sanitizeFileSegment(record.title || 'Orchestral_Score', 'Orchestral_Score');
  const sourceFileName = record.fileName || `${safeTitle}.pdf`;

  // 1. Source Score File (PDF / Image Blob)
  if (record.fileBlob) {
    contentZip.folder('source')?.file(sourceFileName, record.fileBlob);
  }

  // 2. Serializable Project Workspace JSON (omitting binary fileBlob which lives in source/)
  const { fileBlob: _omittedBlob, ...serializableRecord } = record;
  const projectPayload = {
    ...serializableRecord,
    sourceFilePath: record.fileBlob ? `source/${sourceFileName}` : null,
    lockedToOwner,
  };
  contentZip
    .folder('workspace')
    ?.file('project.json', JSON.stringify(projectPayload, null, 2));

  // 3. Full Conductor Score Exports (MusicXML + MIDI)
  if (fullScore?.musicxml) {
    const fullFolder = contentZip.folder('exports/full_score');
    const scoreBase = sanitizeFileSegment(
      fullScore.filename.replace(/\.(musicxml|xml)$/i, ''),
      `${safeTitle}_Full_Score`
    );
    fullFolder?.file(`${scoreBase}.musicxml`, fullScore.musicxml);
    try {
      const midiBytes = musicXmlToMidiBytes(fullScore.musicxml);
      fullFolder?.file(`${scoreBase}.mid`, midiBytes);
    } catch (e) {
      console.warn('Could not synthesize full-score MIDI for .ptra archive:', e);
    }
  }

  // 4. Individual Transcribed Parts (MusicXML + Raw MusicXML + MIDI + Note Previews)
  const xmlFolder = contentZip.folder('exports/parts_musicxml');
  const rawXmlFolder = contentZip.folder('exports/parts_raw_musicxml');
  const midiFolder = contentZip.folder('exports/parts_midi');
  const previewsFolder = contentZip.folder('note_previews');

  const parts: any[] = Array.isArray(record.analysisResult?.parts)
    ? record.analysisResult.parts
    : [];
  let transcribedPartsCount = 0;

  for (const part of parts) {
    const partKey = `part-${part.staveIndex}`;
    const entry = record.homrResultsByKey?.[partKey];
    if (!entry?.musicxml) continue;
    transcribedPartsCount++;

    const numPrefix = String(part.staveIndex).padStart(2, '0');
    const safePart = sanitizeFileSegment(part.name || part.shortName, `Part_${numPrefix}`);
    const baseName = `${numPrefix}_${safePart}`;

    xmlFolder?.file(`${baseName}.musicxml`, entry.musicxml);
    if (entry.rawMusicxml) {
      rawXmlFolder?.file(`${baseName}.raw.musicxml`, entry.rawMusicxml);
    }

    try {
      const midiBytes = musicXmlToMidiBytes(entry.musicxml);
      midiFolder?.file(`${baseName}.mid`, midiBytes);
    } catch (e) {
      console.warn(`Could not synthesize MIDI for ${part.name} in .ptra archive:`, e);
    }

    const summary: MusicXmlSummary =
      entry.summary || summarizeMusicXml(entry.musicxml, 0, part.percussionPreset);
    const previewTxt = buildPartNotePreviewText(part, summary, entry.rhythmCheck);
    previewsFolder?.file(`${baseName}_notes.txt`, previewTxt);
    previewsFolder?.file(
      `${baseName}_notes.json`,
      JSON.stringify(
        {
          staveIndex: part.staveIndex,
          partName: part.name,
          shortName: part.shortName,
          section: part.section,
          clef: summary.clefLabel,
          writtenKey: summary.keyLabel,
          concertKey: formatFifthsLabel(record.scoreConcertFifths),
          timeSignature: summary.timeSignature,
          transposeLabel: summary.transposeLabel,
          isUnpitched: Boolean(summary.isUnpitched),
          percussionPresetId: summary.percussionPresetId || part.percussionPreset || null,
          measureCount: summary.measureCount,
          noteCount: summary.noteCount,
          restCount: summary.restCount,
          rhythmCheck: entry.rhythmCheck || null,
          measures: summary.measures,
        },
        null,
        2
      )
    );
  }

  // Also include any individual system strip transcriptions (`p1-s0`, etc.) in note_previews/strips/
  const stripPreviewFolder = contentZip.folder('note_previews/system_strips');
  for (const [key, entry] of Object.entries(record.homrResultsByKey || {})) {
    if (key.startsWith('part-') || !entry?.musicxml) continue;
    const safeStripKey = sanitizeFileSegment(key, 'strip');
    const summary: MusicXmlSummary = entry.summary || summarizeMusicXml(entry.musicxml);
    stripPreviewFolder?.file(
      `${safeStripKey}_notes.txt`,
      buildPartNotePreviewText({ name: entry.filename || key }, summary, entry.rhythmCheck)
    );
  }

  const exportedAt = new Date().toISOString();
  const manifest: PtraManifest = {
    format: 'partitura-ptra',
    version: 1,
    mode: 'orchestral',
    exportedAt,
    title: record.title || 'Untitled Orchestral Score',
    composer: record.composer || 'Unknown Composer',
    pageCount: record.pageCount || 1,
    partsCount: parts.length,
    transcribedPartsCount,
    accessControl: {
      lockedToOwner: Boolean(lockedToOwner),
    },
  };

  const finalZip = new JSZip();

  if (lockedToOwner && ownerUser) {
    const innerBytes = await contentZip.generateAsync({
      type: 'uint8array',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
    });
    const ownerUidHash = await sha256Hex(ownerUser.uid);
    const emailHint = maskEmailHint(ownerUser.email);
    const { ciphertextBytes, encryption } = await encryptPayloadBytesForOwner(
      innerBytes,
      ownerUser.uid
    );

    manifest.accessControl = {
      lockedToOwner: true,
      ownerUidHash,
      ownerEmailHint: emailHint,
      ownerDisplayNameHint: ownerUser.displayName || undefined,
      encryption,
    };

    finalZip.file('manifest.json', JSON.stringify(manifest, null, 2));
    finalZip.folder('workspace')?.file('locked_payload.enc.bin', ciphertextBytes);
    finalZip.file(
      'README.txt',
      [
        `Partitura Project Archive (.ptra) — OWNER-LOCKED`,
        `================================================`,
        `Title: ${manifest.title}`,
        `Composer: ${manifest.composer}`,
        `Mode: Orchestral Studio`,
        `Exported: ${exportedAt}`,
        `Security: Locked to Owner (${emailHint}) via AES-256-GCM`,
        ``,
        `This .ptra project file is encrypted and locked by its owner.`,
        `To open it, sign in to Partitura with the owner's Google Account (${emailHint})`,
        `and drop or import this .ptra file into the workspace.`,
      ].join('\n') + '\n'
    );
  } else {
    // Unlocked .ptra: copy all files into finalZip alongside manifest.json and README.txt
    contentZip.forEach((relPath, fileObj) => {
      if (!fileObj.dir) {
        finalZip.file(relPath, fileObj.async('uint8array'));
      }
    });
    finalZip.file('manifest.json', JSON.stringify(manifest, null, 2));
    finalZip.file(
      'README.txt',
      [
        `Partitura Project Archive (.ptra)`,
        `=================================`,
        `Title: ${manifest.title}`,
        `Composer: ${manifest.composer}`,
        `Mode: Orchestral Studio`,
        `Pages: ${manifest.pageCount} | Parts: ${manifest.transcribedPartsCount}/${manifest.partsCount} Transcribed`,
        `Exported: ${exportedAt}`,
        `Security: Unlocked (Portable across any Partitura instance)`,
        ``,
        `How to Open:`,
        `  Drop this .ptra file directly into Partitura's upload dropzone or click "Open .ptra"`,
        `  in the Saved Score Projects shelf to restore the entire workspace, stave/barline cuts,`,
        `  Concert Key, MuseScore Percussion Readout presets, and editable MusicXML measures.`,
        ``,
        `Archive Folders:`,
        `  - manifest.json             : .ptra metadata and lock header`,
        `  - workspace/project.json    : Complete Partitura orchestral project state`,
        `  - source/                   : Original score PDF / image file`,
        `  - exports/full_score/       : Combined Full Score .musicxml and .mid`,
        `  - exports/parts_musicxml/   : Individual instrument .musicxml files`,
        `  - exports/parts_midi/       : Individual instrument .mid files`,
        `  - note_previews/            : Human-readable measure-by-measure note token readouts`,
      ].join('\n') + '\n'
    );
  }

  const finalBlob = await finalZip.generateAsync({
    type: 'blob',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
    mimeType: 'application/octet-stream',
  });

  let fileCount = 0;
  contentZip.forEach((_relPath, fileObj) => {
    if (!fileObj.dir) fileCount++;
  });
  fileCount += 2; // manifest.json + README.txt

  const lockSuffix = lockedToOwner ? '_locked' : '';
  const filename = `${safeTitle}${lockSuffix}.ptra`;
  triggerBlobDownload(finalBlob, filename);
  return { filename, fileName: filename, fileCount, lockedToOwner: Boolean(lockedToOwner) };
}

/**
 * Exports a Solo Software workspace as a `.ptra` archive and triggers browser download.
 */
export async function exportSoloPtraArchive(
  input: PtraSoloExportInput
): Promise<{ filename: string; fileName: string; fileCount: number; lockedToOwner: boolean }> {
  const { draft, title, lockedToOwner = false, ownerUser } = input;
  if (lockedToOwner && (!ownerUser || !ownerUser.uid)) {
    throw new Error(
      'Please sign in with your Google Account first to lock a .ptra file to your owner account.'
    );
  }

  const contentZip = new JSZip();
  const firstPageName = draft.pages?.[0]?.sourceFileName || 'Solo_Score';
  const inferredTitle =
    title ||
    draft.result?.summaries?.[0]?.partName ||
    firstPageName.replace(/\.[^/.]+$/, '') ||
    'Solo_Score';
  const safeTitle = sanitizeFileSegment(inferredTitle, 'Solo_Score');

  // 1. Save Solo workspace state in workspace/project.json
  contentZip.folder('workspace')?.file(
    'project.json',
    JSON.stringify(
      {
        ...draft,
        lockedToOwner: Boolean(lockedToOwner),
      },
      null,
      2
    )
  );

  // 2. Save individual page image files in source/ for easy inspection
  const sourceFolder = contentZip.folder('source');
  for (let i = 0; i < (draft.pages || []).length; i++) {
    const pg = draft.pages[i];
    const dataUrl = String(pg?.imageDataUrl || '');
    const commaIdx = dataUrl.indexOf(',');
    if (commaIdx > 0) {
      const b64 = dataUrl.slice(commaIdx + 1);
      const pgNum = String(i + 1).padStart(2, '0');
      const pgLabel = sanitizeFileSegment(pg.label || `Page_${pgNum}`, `Page_${pgNum}`);
      sourceFolder?.file(`${pgNum}_${pgLabel}.png`, base64ToUint8(b64));
    }
  }

  // 3. Save exported MusicXML, Raw MusicXML, MIDI, Rendered Audio, and Note Previews
  const result = draft.result;
  const summaries: MusicXmlSummary[] = Array.isArray(result?.summaries) ? result.summaries : [];
  if (result?.musicxml) {
    const exportsFolder = contentZip.folder('exports');
    const baseFilename = sanitizeFileSegment(
      String(result.filename || `${safeTitle}.musicxml`).replace(/\.(musicxml|xml)$/i, ''),
      safeTitle
    );
    exportsFolder?.file(`${baseFilename}.musicxml`, result.musicxml);
    if (result.rawMusicxml) {
      exportsFolder?.file(`${baseFilename}.raw.musicxml`, result.rawMusicxml);
    }
    try {
      const midiBytes = musicXmlToMidiBytes(result.musicxml);
      exportsFolder?.file(`${baseFilename}.mid`, midiBytes);
    } catch (e) {
      console.warn('Could not synthesize Solo MIDI for .ptra archive:', e);
    }

    const previewsFolder = contentZip.folder('note_previews');
    summaries.forEach((sum, idx) => {
      const partLabel = sanitizeFileSegment(
        sum.partName || `Part_${idx + 1}`,
        `Part_${idx + 1}`
      );
      const previewTxt = buildPartNotePreviewText(
        { name: sum.partName || `Part ${idx + 1}` },
        sum,
        result.rhythmCheck
      );
      previewsFolder?.file(`${ String(idx + 1).padStart(2, '0') }_${partLabel}_notes.txt`, previewTxt);
      previewsFolder?.file(
        `${String(idx + 1).padStart(2, '0')}_${partLabel}_notes.json`,
        JSON.stringify(sum, null, 2)
      );
    });
  }

  const exportedAt = new Date().toISOString();
  const manifest: PtraManifest = {
    format: 'partitura-ptra',
    version: 1,
    mode: 'solo',
    exportedAt,
    title: inferredTitle,
    composer: 'Solo Software Workspace',
    pageCount: (draft.pages || []).length,
    partsCount: summaries.length || 1,
    transcribedPartsCount: result?.musicxml ? summaries.length || 1 : 0,
    accessControl: {
      lockedToOwner: Boolean(lockedToOwner),
    },
  };

  const finalZip = new JSZip();

  if (lockedToOwner && ownerUser) {
    const innerBytes = await contentZip.generateAsync({
      type: 'uint8array',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
    });
    const ownerUidHash = await sha256Hex(ownerUser.uid);
    const emailHint = maskEmailHint(ownerUser.email);
    const { ciphertextBytes, encryption } = await encryptPayloadBytesForOwner(
      innerBytes,
      ownerUser.uid
    );

    manifest.accessControl = {
      lockedToOwner: true,
      ownerUidHash,
      ownerEmailHint: emailHint,
      ownerDisplayNameHint: ownerUser.displayName || undefined,
      encryption,
    };

    finalZip.file('manifest.json', JSON.stringify(manifest, null, 2));
    finalZip.folder('workspace')?.file('locked_payload.enc.bin', ciphertextBytes);
    finalZip.file(
      'README.txt',
      [
        `Partitura Project Archive (.ptra) — OWNER-LOCKED`,
        `================================================`,
        `Title: ${manifest.title}`,
        `Mode: Solo Software`,
        `Exported: ${exportedAt}`,
        `Security: Locked to Owner (${emailHint}) via AES-256-GCM`,
        ``,
        `This .ptra project file is encrypted and locked by its owner.`,
        `To open it, sign in to Partitura with the owner's Google Account (${emailHint})`,
        `and drop or import this .ptra file into the workspace.`,
      ].join('\n') + '\n'
    );
  } else {
    contentZip.forEach((relPath, fileObj) => {
      if (!fileObj.dir) {
        finalZip.file(relPath, fileObj.async('uint8array'));
      }
    });
    finalZip.file('manifest.json', JSON.stringify(manifest, null, 2));
    finalZip.file(
      'README.txt',
      [
        `Partitura Project Archive (.ptra)`,
        `=================================`,
        `Title: ${manifest.title}`,
        `Mode: Solo Software`,
        `Pages: ${manifest.pageCount} | Transcribed Parts: ${manifest.transcribedPartsCount}`,
        `Exported: ${exportedAt}`,
        `Security: Unlocked (Portable across any Partitura instance)`,
      ].join('\n') + '\n'
    );
  }

  const finalBlob = await finalZip.generateAsync({
    type: 'blob',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
    mimeType: 'application/octet-stream',
  });

  let fileCount = 0;
  contentZip.forEach((_relPath, fileObj) => {
    if (!fileObj.dir) fileCount++;
  });
  fileCount += 2; // manifest.json + README.txt

  const lockSuffix = lockedToOwner ? '_locked' : '';
  const filename = `${safeTitle}_solo${lockSuffix}.ptra`;
  triggerBlobDownload(finalBlob, filename);
  return { filename, fileName: filename, fileCount, lockedToOwner: Boolean(lockedToOwner) };
}

/**
 * Parses, verifies Owner Lock (if enabled), decrypts (if locked), and restores a `.ptra` archive.
 */
export async function importPtraArchive(
  file: File | Blob,
  currentUser?: PtraOwnerUser | null
): Promise<PtraImportResult> {
  let outerZip: JSZip;
  try {
    outerZip = await JSZip.loadAsync(file);
  } catch {
    throw new Error('Invalid .ptra file: could not read archive container.');
  }

  const manifestFile = outerZip.file('manifest.json');
  if (!manifestFile) {
    throw new Error('Invalid .ptra file: missing manifest.json header.');
  }

  let manifest: PtraManifest;
  try {
    manifest = JSON.parse(await manifestFile.async('string')) as PtraManifest;
  } catch {
    throw new Error('Invalid .ptra file: corrupted manifest.json header.');
  }

  if (manifest.format !== 'partitura-ptra') {
    throw new Error('Unsupported archive format: expected a Partitura .ptra project file.');
  }

  let activeZip = outerZip;
  const isLocked = Boolean(manifest.accessControl?.lockedToOwner);

  if (isLocked) {
    const emailHint = manifest.accessControl.ownerEmailHint || 'the project owner';
    if (!currentUser || !currentUser.uid) {
      throw new Error(
        `Locked .ptra Archive: This file is locked by its owner (${emailHint}). Please sign in with the owner's Google Account in the top bar to open it.`
      );
    }

    const currentUidHash = await sha256Hex(currentUser.uid);
    if (
      manifest.accessControl.ownerUidHash &&
      currentUidHash !== manifest.accessControl.ownerUidHash
    ) {
      throw new Error(
        `Access Denied: This .ptra file is locked to ${emailHint}, and you are signed in as ${
          currentUser.email || 'a different account'
        }. Only the owner can open this file.`
      );
    }

    const encryptedFile = outerZip.file('workspace/locked_payload.enc.bin');
    if (!encryptedFile || !manifest.accessControl.encryption) {
      throw new Error('Corrupted locked .ptra file: encrypted workspace payload is missing.');
    }

    const ciphertextBytes = await encryptedFile.async('uint8array');
    let decryptedInnerZipBytes: Uint8Array;
    try {
      decryptedInnerZipBytes = await decryptPayloadBytesForOwner(
        ciphertextBytes,
        currentUser.uid,
        manifest.accessControl.encryption
      );
    } catch {
      throw new Error(
        `Access Denied: Could not unlock .ptra archive with the current account (${
          currentUser.email || 'unknown'
        }). Only the owner (${emailHint}) can open this file.`
      );
    }

    activeZip = await JSZip.loadAsync(decryptedInnerZipBytes);
  }

  const projectJsonFile = activeZip.file('workspace/project.json');
  if (!projectJsonFile) {
    throw new Error('Invalid .ptra archive: missing workspace/project.json state.');
  }

  const rawProjectData = JSON.parse(await projectJsonFile.async('string'));

  if (manifest.mode === 'solo') {
    const draft: Omit<SavedSoloDraftRecord, 'id'> = {
      pages: Array.isArray(rawProjectData.pages) ? rawProjectData.pages : [],
      selectedPageId: rawProjectData.selectedPageId || null,
      detectTitle: Boolean(rawProjectData.detectTitle ?? true),
      largePage: Boolean(rawProjectData.largePage ?? false),
      metronomeBpm: String(rawProjectData.metronomeBpm || ''),
      tempoBpm: String(rawProjectData.tempoBpm || ''),
      runRhythmCheck: Boolean(rawProjectData.runRhythmCheck ?? true),
      result: rawProjectData.result || null,
      activePartIdx: Number(rawProjectData.activePartIdx) || 0,
      updatedAt: Number(rawProjectData.updatedAt) || Date.now(),
    };

    return {
      mode: 'solo',
      manifest,
      title: manifest.title || 'Solo Score',
      ownerEmailHint: manifest.accessControl?.ownerEmailHint,
      draft,
      lockedToOwner: isLocked,
    };
  }

  // Orchestral mode restoration
  let restoredBlob: Blob | null = null;
  const sourceFilePath =
    rawProjectData.sourceFilePath ||
    (rawProjectData.fileName ? `source/${rawProjectData.fileName}` : null);

  if (sourceFilePath) {
    const sourceEntry = activeZip.file(sourceFilePath);
    if (sourceEntry) {
      const bytes = await sourceEntry.async('uint8array');
      restoredBlob = new Blob([bytes as unknown as BlobPart], {
        type: rawProjectData.fileType || 'application/pdf',
      });
    }
  }

  // Fallback: look for any file inside source/ if exact filename didn't match
  if (!restoredBlob) {
    const sourceFiles = activeZip.file(/^source\/.+/);
    if (sourceFiles && sourceFiles.length > 0) {
      const bytes = await sourceFiles[0].async('uint8array');
      restoredBlob = new Blob([bytes as unknown as BlobPart], {
        type: rawProjectData.fileType || 'application/pdf',
      });
    }
  }

  // Recompute summaries for homrResultsByKey if any summary was omitted
  const homrResultsByKey: Record<string, any> = { ...(rawProjectData.homrResultsByKey || {}) };
  const partsList: any[] = Array.isArray(rawProjectData.analysisResult?.parts)
    ? rawProjectData.analysisResult.parts
    : [];
  const partsByStave = new Map<number, any>(partsList.map((p) => [Number(p.staveIndex), p]));

  for (const [k, entry] of Object.entries(homrResultsByKey)) {
    if (entry && entry.musicxml && !entry.summary) {
      const partMeta = entry.partId ? partsByStave.get(Number(entry.partId)) : undefined;
      homrResultsByKey[k] = {
        ...entry,
        summary: summarizeMusicXml(entry.musicxml, 0, partMeta?.percussionPreset),
      };
    }
  }

  const now = Date.now();
  const record: SavedOrchestralProjectRecord = {
    id: rawProjectData.id || `proj-${now}-${Math.random().toString(36).slice(2, 8)}`,
    title: String(rawProjectData.title || manifest.title || 'Untitled Orchestral Score'),
    composer: String(rawProjectData.composer || manifest.composer || 'Unknown Composer'),
    fileName: String(rawProjectData.fileName || 'score.pdf'),
    fileSize: Number(rawProjectData.fileSize) || restoredBlob?.size || 0,
    fileType: String(rawProjectData.fileType || 'application/pdf'),
    fileBlob: restoredBlob,
    pageCount: Number(rawProjectData.pageCount || manifest.pageCount) || 1,
    partsCount: Number(rawProjectData.partsCount || partsList.length) || 0,
    transcribedPartsCount:
      Number(rawProjectData.transcribedPartsCount) ||
      partsList.filter((p) => Boolean(homrResultsByKey[`part-${p.staveIndex}`]?.musicxml)).length,
    activeStage: String(rawProjectData.activeStage || 'stage0_preprocess'),
    primaryMusicPage: Number(rawProjectData.primaryMusicPage) || 1,
    includedPages: Array.isArray(rawProjectData.includedPages)
      ? rawProjectData.includedPages
      : undefined,
    stage2PageNum: Number(rawProjectData.stage2PageNum) || 1,
    scoreConcertFifths: Number(rawProjectData.scoreConcertFifths) || 0,
    stitchAllPages: rawProjectData.stitchAllPages !== false,
    selectedStripPartId:
      Number(rawProjectData.selectedStripPartId) || partsList[0]?.staveIndex || 1,
    analysisResult: rawProjectData.analysisResult || null,
    renderedPageSnapshot: rawProjectData.renderedPageSnapshot || null,
    pageDividers: rawProjectData.pageDividers || {},
    customBarlinesByStripKey: rawProjectData.customBarlinesByStripKey || {},
    homrResultsByKey,
    createdAt: Number(rawProjectData.createdAt) || now,
    updatedAt: now,
  };

  return {
    mode: 'orchestral',
    manifest,
    title: record.title,
    ownerEmailHint: manifest.accessControl?.ownerEmailHint,
    record,
    lockedToOwner: isLocked,
  };
}
