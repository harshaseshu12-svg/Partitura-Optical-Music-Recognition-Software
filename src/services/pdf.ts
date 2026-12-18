/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import * as pdfjsLib from 'pdfjs-dist';
// @ts-expect-error pdfjs-dist worker module exports WorkerMessageHandler without separate d.ts
import * as pdfjsWorker from 'pdfjs-dist/build/pdf.worker.min.mjs';
import {
  detectClefsAndKeySignaturesInMeasureOne,
  StaveHeaderDetection,
  StavePixelBounds,
  PageHeaderMatchResult,
} from './clefKeyMatcher';

export type { StaveHeaderDetection, PageHeaderMatchResult };

if (typeof globalThis !== 'undefined') {
  (globalThis as any).pdfjsWorker = pdfjsWorker;
}
pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs';

export interface ReconstructedTextLine {
  text: string;
  cleanText: string;
  box_2d: [number, number, number, number]; // [ymin, xmin, ymax, xmax] normalized 0-1000 on full page
  pageNumber: number;
}

export interface StaveBand {
  staveNumber: number;
  ymin: number; // 0-1000
  ymax: number; // 0-1000
  centerY: number; // 0-1000
  labelBox?: [number, number, number, number]; // [ymin, xmin, ymax, xmax] 0-1000 on full page
}

export interface RenderedPageData {
  pageNumber: number;
  width: number;
  height: number;
  fullPageImage: string;
  leftMarginLines: ReconstructedTextLine[];
  detectedStaveBands: StaveBand[];
  detectedVerticalDividers?: number[]; // Sorted M+1 X coordinates in 0..1000: [m1StartAfterClef, bar1, bar2, ..., rightEndBar]
  detectedSystemLeftX?: number; // Leftmost system barline X (before clef/key/time) in 0..1000
  detectedStaveHeaders?: StaveHeaderDetection[];
  detectedHasTimeSignature?: boolean;
}

export interface FirstInstrumentPagePayload {
  pageNumber: number;
  pageCount: number;
  width: number;
  height: number;
  fullPageImage: string;
  aiScanImage: string; // Left 50% of the score page at 1200px height
  leftMarginLines: ReconstructedTextLine[];
  detectedStaveBands: StaveBand[];
  detectedVerticalDividers: number[];
  detectedSystemLeftX: number;
  detectedStaveHeaders?: StaveHeaderDetection[];
  detectedHasTimeSignature?: boolean;
  pdfMeta: {
    title?: string;
    author?: string;
    subject?: string;
    creator?: string;
  };
  session: ScorePdfSession;
}

const INSTRUMENT_KEYWORDS = [
  'piccolo', 'picc', 'flute', 'flauto', 'fl.', 'oboe', 'ob.', 'english horn', 'cor anglais',
  'clarinet', 'cl.', 'bass clarinet', 'b. cl', 'bassoon', 'fagotto', 'bsn', 'contrabassoon',
  'saxophone', 'sax', 'horn', 'corno', 'hn.', 'trumpet', 'tromba', 'tpt', 'cornet',
  'trombone', 'tbn', 'bass trombone', 'euphonium', 'baritone', 'tuba',
  'timpani', 'timp', 'percussion', 'perc', 'drum', 'snare', 'bass drum', 'cymbal', 'bells',
  'glockenspiel', 'xylophone', 'vibraphone', 'marimba', 'chimes', 'triangle', 'tam-tam', 'mal.', 'mallets',
  'harp', 'arpa', 'piano', 'pno', 'celesta', 'organ', 'harpsichord',
  'soprano', 'alto', 'tenor', 'baritone', 'bass', 'choir', 'chorus', 'voice',
  'violin', 'violino', 'vln', 'viola', 'vla', 'cello', 'violoncello', 'vc.',
  'double bass', 'contrabass', 'contrabasso', 'string bass', 'd.b.', 'cb.', 'inst.', 'inst'
];

function cleanMusicGlyphs(raw: string): string {
  return raw
    .replace(/α/g, 'b')
    .replace(/β/g, 'b')
    .replace(/[∑ŒÓ‰ιΙãœ%Α]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function insertReadableSpaces(raw: string): string {
  return raw
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/(Clarinet|Trumpet|Horn|Flute|Oboe|Bassoon|Trombone|Percussion|Violin)in\b/gi, '$1 in')
    .replace(/([a-zA-Z])(\d)/g, '$1 $2')
    .replace(/\b(Violin|Vln)\s+(I\s+I)\b/gi, '$1 II')
    .replace(/\bI\s+I\b/g, 'II')
    .replace(/\bI\s+I\s+I\b/g, 'III')
    .replace(/\bI\s+V\b/g, 'IV')
    .replace(/\s+/g, ' ')
    .trim();
}

export function looksLikeInstrumentLabel(text: string): boolean {
  const lower = text.toLowerCase();
  if (lower.length < 2 || lower.length > 42) return false;
  if (lower.includes('score in') || lower.includes('copyright') || lower.includes('all rights')) return false;
  if (lower.includes('deliberately') || lower.includes('allegro') || lower.includes('andante') || lower.includes('tempo')) return false;
  return INSTRUMENT_KEYWORDS.some((kw) => lower.includes(kw));
}

export async function extractStructuredLinesFromPage(
  page: any,
  pageNumber: number
): Promise<{
  leftMarginLabels: ReconstructedTextLine[];
}> {
  const vp = page.getViewport({ scale: 1.0 });
  const tc = await page.getTextContent();

  interface CharItem {
    str: string;
    x: number;
    y: number;
    w: number;
    h: number;
  }

  const rawChars: CharItem[] = [];
  for (const it of tc.items as any[]) {
    if (!it.str || !it.str.trim()) continue;
    const tx = it.transform ? it.transform[4] : 0;
    const ty = it.transform ? it.transform[5] : 0;
    const y = vp.height - ty;
    const w = Math.max(2, it.width || 4);
    const h = Math.max(5, it.height || 7.5);
    rawChars.push({ str: it.str, x: tx, y, w, h });
  }

  const rows: { y: number; chars: CharItem[] }[] = [];
  for (const c of rawChars) {
    let row = rows.find((r) => Math.abs(r.y - c.y) < 3.5);
    if (!row) {
      row = { y: c.y, chars: [] };
      rows.push(row);
    }
    row.chars.push(c);
  }
  rows.sort((a, b) => a.y - b.y);

  const leftMarginLabels: ReconstructedTextLine[] = [];

  for (const row of rows) {
    row.chars.sort((a, b) => a.x - b.x);

    const clusters: CharItem[][] = [];
    let currentCluster: CharItem[] = [];
    for (const c of row.chars) {
      if (currentCluster.length > 0) {
        const prev = currentCluster[currentCluster.length - 1];
        const gap = c.x - (prev.x + prev.w);
        if (gap > 6.5) {
          clusters.push(currentCluster);
          currentCluster = [];
        }
      }
      currentCluster.push(c);
    }
    if (currentCluster.length > 0) clusters.push(currentCluster);

    if (clusters.length > 0) {
      const firstCluster = clusters[0];
      let rawText = '';
      let lastRight: number | null = null;
      for (const ch of firstCluster) {
        if (lastRight !== null && ch.x - lastRight > 1.35) {
          rawText += ' ';
        }
        rawText += ch.str;
        lastRight = ch.x + ch.w;
      }

      const cleaned = insertReadableSpaces(cleanMusicGlyphs(rawText));
      if (!/[a-zA-Z]{2,}/.test(cleaned)) continue;

      const xminPt = Math.min(...firstCluster.map((c) => c.x));
      const xmaxPt = Math.max(...firstCluster.map((c) => c.x + c.w));
      const maxH = Math.max(...firstCluster.map((c) => c.h));
      const yminPt = row.y - maxH * 0.92;
      const ymaxPt = row.y + maxH * 0.22;

      const box_2d: [number, number, number, number] = [
        Math.max(0, Math.min(1000, Math.round((yminPt / vp.height) * 1000))),
        Math.max(0, Math.min(1000, Math.round((xminPt / vp.width) * 1000))),
        Math.max(0, Math.min(1000, Math.round((ymaxPt / vp.height) * 1000))),
        Math.max(0, Math.min(1000, Math.round((xmaxPt / vp.width) * 1000))),
      ];

      if (box_2d[0] < 20 || box_2d[2] > 985) continue;

      if (xminPt < vp.width * 0.22 && xmaxPt < vp.width * 0.32) {
        leftMarginLabels.push({
          text: cleaned,
          cleanText: cleaned.toLowerCase().replace(/[^a-z0-9]/g, ''),
          box_2d,
          pageNumber,
        });
      }
    }
  }

  return { leftMarginLabels };
}

/**
 * Universal OMR staff-line and left-margin label box detector.
 * Works on both vector PDFs and scanned/rasterized score images of any ensemble size.
 */
export function detectStavesFromCanvas(canvas: HTMLCanvasElement): StaveBand[] {
  const ctx = canvas.getContext('2d');
  if (!ctx) return [];

  const { width, height } = canvas;
  const imgData = ctx.getImageData(0, 0, width, height).data;

  // 1. Measure horizontal staff-line ink density across the system body [20% .. 88% width]
  const xStart = Math.floor(width * 0.20);
  const xEnd = Math.floor(width * 0.88);
  const span = Math.max(10, xEnd - xStart);

  const rowScore = new Float32Array(height);
  for (let y = 0; y < height; y++) {
    let ink = 0;
    const rowOffset = y * width * 4;
    for (let x = xStart; x < xEnd; x += 2) {
      const idx = rowOffset + x * 4;
      const lum = 0.299 * imgData[idx] + 0.587 * imgData[idx + 1] + 0.114 * imgData[idx + 2];
      if (lum < 228) ink++;
    }
    rowScore[y] = ink / (span / 2);
  }

  // 2. Extract horizontal staff-line y centers
  const lineRows: number[] = [];
  let inLine = false;
  let lStart = 0;
  const maxSingleLineThickness = Math.max(5, height * 0.0065);
  const maxMergedBandThickness = Math.max(12, height * 0.035);

  for (let y = Math.floor(height * 0.015); y < Math.floor(height * 0.985); y++) {
    if (rowScore[y] > 0.45 && !inLine) {
      inLine = true;
      lStart = y;
    } else if (rowScore[y] <= 0.45 && inLine) {
      inLine = false;
      const thickness = y - lStart;
      if (thickness <= maxSingleLineThickness) {
        lineRows.push((lStart + y - 1) / 2);
      } else if (thickness <= maxMergedBandThickness) {
        lineRows.push(lStart + 1);
        lineRows.push(y - 2);
      }
    }
  }

  if (lineRows.length === 0) return [];

  // 3. Estimate inter-line spacing within a staff (40th percentile of consecutive line diffs)
  const diffs: number[] = [];
  for (let i = 1; i < lineRows.length; i++) {
    diffs.push(lineRows[i] - lineRows[i - 1]);
  }
  const sortedDiffs = [...diffs].sort((a, b) => a - b);
  const lineSpacing =
    sortedDiffs.length > 0
      ? Math.max(2.5, sortedDiffs[Math.floor(sortedDiffs.length * 0.4)])
      : Math.max(3.5, height * 0.003);

  // 4. Group horizontal staff lines into complete staves (5-line staves as well as 1- or 2-line percussion staves)
  const rawStaves: number[][] = [];
  let curr: number[] = [lineRows[0]];
  for (let i = 1; i < lineRows.length; i++) {
    const gap = lineRows[i] - lineRows[i - 1];
    if (gap <= lineSpacing * 2.35 || (curr.length <= 2 && gap <= lineSpacing * 4.3)) {
      curr.push(lineRows[i]);
    } else {
      rawStaves.push(curr);
      curr = [lineRows[i]];
    }
  }
  if (curr.length > 0) rawStaves.push(curr);

  // Filter out isolated single-line noise and top/bottom publisher/copyright footer blocks
  // (e.g. Mutopia/IMSLP footer text & border rules at the extreme top or bottom edge)
  const validStaves = rawStaves.filter((st, idx) => {
    const isEdge = idx === 0 || idx === rawStaves.length - 1;
    const minYNorm = (Math.min(...st) / Math.max(1, height)) * 1000;
    const maxYNorm = (Math.max(...st) / Math.max(1, height)) * 1000;

    if (st.length < 2) {
      // A 1-line percussion staff sits between other staves inside the system
      return !isEdge;
    }

    if (rawStaves.length >= 3 && isEdge && (maxYNorm > 935 || minYNorm < 65)) {
      if (st.length < 5) return false;
      // Real musical staves have continuous dark horizontal lines (>0.68 rowScore) and uniform inter-line gaps;
      // copyright footer text rows have patchy ink (~0.45-0.58) and irregular vertical gaps.
      const avgLineInk =
        st.reduce((acc, yRow) => acc + rowScore[Math.max(0, Math.min(height - 1, Math.round(yRow)))], 0) /
        st.length;
      const gaps: number[] = [];
      for (let i = 1; i < st.length; i++) gaps.push(st[i] - st[i - 1]);
      const minGap = Math.min(...gaps);
      const maxGap = Math.max(...gaps);
      if (avgLineInk < 0.66 || minGap < lineSpacing * 0.55 || maxGap / Math.max(1, minGap) > 2.2) {
        return false;
      }
    }

    return true;
  });

  if (validStaves.length === 0) return [];

  // 5. Find leftmost X coordinate where the horizontal staff lines begin (system barline X)
  let staffLeftX = Math.floor(width * 0.12);
  for (let x = Math.floor(width * 0.05); x < Math.floor(width * 0.28); x++) {
    let darkOnLines = 0;
    for (const r of lineRows) {
      const y = Math.round(r);
      const idx = (y * width + x) * 4;
      const lum = 0.299 * imgData[idx] + 0.587 * imgData[idx + 1] + 0.114 * imgData[idx + 2];
      if (lum < 215) darkOnLines++;
    }
    if (darkOnLines > lineRows.length * 0.68) {
      staffLeftX = x;
      break;
    }
  }

  const labelSearchRight = Math.max(12, staffLeftX - Math.round(width * 0.014));
  const labelSearchLeft = Math.floor(width * 0.018);
  const braceSafeRight = Math.max(12, staffLeftX - Math.round(width * 0.022));

  const findInkBox = (
    y0: number,
    y1: number,
    x0: number,
    x1: number
  ): [number, number, number, number] | undefined => {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let count = 0;
    const sy0 = Math.max(0, Math.floor(y0));
    const sy1 = Math.min(height - 1, Math.ceil(y1));
    const sx0 = Math.max(0, Math.floor(x0));
    const sx1 = Math.min(width - 1, Math.ceil(x1));

    for (let y = sy0; y <= sy1; y++) {
      const rowOff = y * width * 4;
      for (let x = sx0; x <= sx1; x++) {
        const idx = rowOff + x * 4;
        const lum = 0.299 * imgData[idx] + 0.587 * imgData[idx + 1] + 0.114 * imgData[idx + 2];
        if (lum < 205) {
          count++;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (count < 5) return undefined;
    return [
      Math.round((minY / height) * 1000),
      Math.round((minX / width) * 1000),
      Math.round((maxY / height) * 1000),
      Math.round((maxX / width) * 1000),
    ];
  };

  return validStaves.map((st, idx) => {
    const stTop = Math.min(...st) - lineSpacing * 0.75;
    const stBot = Math.max(...st) + lineSpacing * 0.75;
    const ymin = Math.max(0, Math.min(1000, Math.round((stTop / height) * 1000)));
    const ymax = Math.max(0, Math.min(1000, Math.round((stBot / height) * 1000)));
    const centerY = Math.round((ymin + ymax) / 2);

    let labelBox = findInkBox(
      stTop - lineSpacing * 0.4,
      stBot + lineSpacing * 0.4,
      labelSearchLeft,
      labelSearchRight
    );

    // If this staff is part of a 2-stave Grand Staff (e.g. Piano, Harp, Organ) where the label
    // is centered in the inter-stave gap between braced staves, locate the shared label X-bounds
    // and align the box vertically with this staff's centerY.
    if (!labelBox) {
      if (idx < validStaves.length - 1) {
        const nextTop = Math.min(...validStaves[idx + 1]) - lineSpacing * 0.75;
        const shared = findInkBox(stBot, nextTop, labelSearchLeft, braceSafeRight);
        if (shared) {
          labelBox = [Math.max(0, centerY - 4), shared[1], Math.min(1000, centerY + 4), shared[3]];
        }
      }
      if (!labelBox && idx > 0) {
        const prevBot = Math.max(...validStaves[idx - 1]) + lineSpacing * 0.75;
        const shared = findInkBox(prevBot, stTop, labelSearchLeft, braceSafeRight);
        if (shared) {
          labelBox = [Math.max(0, centerY - 4), shared[1], Math.min(1000, centerY + 4), shared[3]];
        }
      }
    }

    return {
      staveNumber: idx + 1,
      ymin,
      ymax,
      centerY,
      labelBox,
    };
  });
}

export function createLeftHalfAiCropFromCanvas(
  sourceCanvas: HTMLCanvasElement,
  detectedStaveBands: StaveBand[] = []
): string {
  const srcHalfWidth = Math.round(sourceCanvas.width * 0.50);
  const srcHeight = sourceCanvas.height;

  const targetHeight = Math.min(1250, srcHeight);
  const scale = targetHeight / srcHeight;
  const targetWidth = Math.round(srcHalfWidth * scale);

  const aiCanvas = document.createElement('canvas');
  aiCanvas.width = targetWidth;
  aiCanvas.height = targetHeight;
  const aiCtx = aiCanvas.getContext('2d');
  if (aiCtx) {
    aiCtx.fillStyle = '#FFFFFF';
    aiCtx.fillRect(0, 0, targetWidth, targetHeight);
    aiCtx.drawImage(
      sourceCanvas,
      0,
      0,
      srcHalfWidth,
      srcHeight,
      0,
      0,
      targetWidth,
      targetHeight
    );

    // Stamp clear #1..#N staff index markers in the far-left margin of the AI scan image
    // so the vision model has a 1-to-1 numbered reference for every staff on the page.
    if (detectedStaveBands.length > 0) {
      aiCtx.font = 'bold 10px monospace';
      aiCtx.textBaseline = 'middle';
      for (const band of detectedStaveBands) {
        const yPx = Math.round((band.centerY / 1000) * targetHeight);
        const tag = `#${band.staveNumber}`;
        const tw = aiCtx.measureText(tag).width + 4;
        aiCtx.fillStyle = '#dc2626';
        aiCtx.fillRect(2, yPx - 6, tw, 12);
        aiCtx.fillStyle = '#ffffff';
        aiCtx.fillText(tag, 4, yPx);
      }
    }
  }
  return aiCanvas.toDataURL('image/jpeg', 0.82);
}

/**
 * /**
 * Detects full-page vertical measure dividers across ALL staves simultaneously on a score page canvas:
 * - `systemLeftX`: The leftmost system barline X (0..1000) before the Clef / Key Signature / Time Signature.
 * - `verticalDividers`: Sorted M+1 X coordinates (0..1000) where:
 *     - `verticalDividers[0]` is `M.1 Start` (immediately AFTER the Clef, Key Signature, and Time Signature column,
 *       so Clefs and Key Signatures are excluded from Measure 1!)
 *     - `verticalDividers[1..M]` are every vertical barline across the orchestral system up to the right end barline.
 */
export function detectVerticalBarlinesFromCanvas(
  canvas: HTMLCanvasElement,
  detectedStaveBands: StaveBand[] = []
): {
  verticalDividers: number[];
  systemLeftX: number;
  staveHeaders: StaveHeaderDetection[];
  hasEnsembleTimeSignature: boolean;
} {
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return {
      systemLeftX: 85,
      verticalDividers: [148, 280, 415, 550, 685, 820, 950],
      staveHeaders: [],
      hasEnsembleTimeSignature: false,
    };
  }

  const { width, height } = canvas;
  const imgData = ctx.getImageData(0, 0, width, height).data;

  const isDark = (x: number, y: number, thresh: number = 206): boolean => {
    if (x < 0 || x >= width || y < 0 || y >= height) return false;
    const idx = (y * width + x) * 4;
    const lum = 0.299 * imgData[idx] + 0.587 * imgData[idx + 1] + 0.114 * imgData[idx + 2];
    return lum < thresh;
  };

  // Build pixel stave intervals [sTopPx, sBotPx] from detectedStaveBands
  const bands =
    detectedStaveBands.length >= 1
      ? detectedStaveBands
      : detectStavesFromCanvas(canvas);

  if (bands.length === 0) {
    return {
      systemLeftX: 85,
      verticalDividers: [148, 280, 415, 550, 685, 820, 950],
      staveHeaders: [],
      hasEnsembleTimeSignature: false,
    };
  }

  // Measure horizontal staff-line density per row so we know exact staff lines vs spaces
  const xMidStart = Math.floor(width * 0.22);
  const xMidEnd = Math.floor(width * 0.86);
  const xMidSamples = Math.max(1, Math.floor((xMidEnd - xMidStart) / 2));
  const rowLineRatio = new Float32Array(height);
  for (let y = 0; y < height; y++) {
    let dark = 0;
    const rowOff = y * width * 4;
    for (let x = xMidStart; x < xMidEnd; x += 2) {
      const idx = rowOff + x * 4;
      const lum = 0.299 * imgData[idx] + 0.587 * imgData[idx + 1] + 0.114 * imgData[idx + 2];
      if (lum < 220) dark++;
    }
    rowLineRatio[y] = dark / xMidSamples;
  }

  interface StavePixelSlice {
    staveIndex: number;
    sTop: number;
    sBot: number;
    localLines: number[];
    spaceRows: number[];
    checkRows: number[];
  }

  const staveSlices: StavePixelSlice[] = [];
  const allStaffLineRows: number[] = [];

  for (let bIdx = 0; bIdx < bands.length; bIdx++) {
    const b = bands[bIdx];
    const rawTop = Math.max(2, Math.floor((b.ymin / 1000) * height));
    const rawBot = Math.min(height - 3, Math.ceil((b.ymax / 1000) * height));
    if (rawBot - rawTop < 6) continue;

    // Refine top and bottom staff lines within [rawTop..rawBot]
    let sTop = rawTop;
    let sBot = rawBot;
    const localLines: number[] = [];
    for (let y = rawTop; y <= rawBot; y++) {
      if (rowLineRatio[y] >= 0.42) {
        localLines.push(y);
        allStaffLineRows.push(y);
      }
    }
    if (localLines.length >= 2) {
      sTop = localLines[0];
      sBot = localLines[localLines.length - 1];
    }
    const stH = Math.max(6, sBot - sTop);

    // Collect interior rows (preferring inter-line space rows where rowLineRatio < 0.48)
    const spaceRows: number[] = [];
    for (let y = sTop + 1; y <= sBot - 1; y++) {
      if (rowLineRatio[y] < 0.52) {
        spaceRows.push(y);
      }
    }
    if (spaceRows.length < 3) {
      for (let y = sTop + 1; y <= sBot - 1; y++) spaceRows.push(y);
    }

    const checkRows = [
      Math.round(sTop + stH * 0.2),
      Math.round(sTop + stH * 0.4),
      Math.round(sTop + stH * 0.6),
      Math.round(sTop + stH * 0.8),
    ];

    staveSlices.push({
      staveIndex: b.staveNumber || bIdx + 1,
      sTop,
      sBot,
      localLines,
      spaceRows,
      checkRows,
    });
  }

  if (staveSlices.length === 0) {
    return {
      systemLeftX: 85,
      verticalDividers: [148, 280, 415, 550, 685, 820, 950],
      staveHeaders: [],
      hasEnsembleTimeSignature: false,
    };
  }

  const staveHeights = staveSlices.map((s) => s.sBot - s.sTop).sort((a, b) => a - b);
  const avgStaveHeightPx = Math.max(
    10,
    staveHeights[Math.floor(staveHeights.length / 2)] || 18
  );

  // 1. Find leftmost X and rightmost X of the horizontal staff lines across the page
  const sampleStaffLines =
    allStaffLineRows.length >= 5
      ? allStaffLineRows
      : staveSlices.flatMap((s) => [s.sTop, Math.round((s.sTop + s.sBot) / 2), s.sBot]);

  let staffLeftPx = Math.round(width * 0.085);
  for (let x = Math.floor(width * 0.035); x < Math.floor(width * 0.26); x++) {
    let hits = 0;
    for (const ly of sampleStaffLines) {
      if (isDark(x, ly, 218)) hits++;
    }
    if (hits >= sampleStaffLines.length * 0.58) {
      staffLeftPx = x;
      break;
    }
  }

  let staffRightPx = Math.round(width * 0.94);
  for (let x = Math.floor(width * 0.985); x > Math.floor(width * 0.72); x--) {
    let hits = 0;
    for (const ly of sampleStaffLines) {
      if (isDark(x, ly, 218)) hits++;
    }
    if (hits >= sampleStaffLines.length * 0.58) {
      staffRightPx = x;
      break;
    }
  }

  // 2. Score every horizontal column X across ALL staves on the page simultaneously
  const scanStartX = Math.max(8, staffLeftPx - 10);
  const scanEndX = Math.min(width - 8, staffRightPx + 10);
  const rawMultiStaveScore = new Float32Array(width);

  for (let x = scanStartX; x <= scanEndX; x++) {
    let staveVoteSum = 0;

    for (const st of staveSlices) {
      let spaceDark = 0;
      for (const sy of st.spaceRows) {
        if (isDark(x, sy, 206) || isDark(x - 1, sy, 206) || isDark(x + 1, sy, 206)) {
          spaceDark++;
        }
      }
      const fillRatio = spaceDark / Math.max(1, st.spaceRows.length);
      if (fillRatio < 0.74) continue;

      // Measure horizontal thinness inside the stave spaces (ignoring the 1 worst space in case of a tie/slur)
      const surrRatios: number[] = [];
      for (const cy of st.checkRows) {
        let surrDark = 0;
        for (let dx = -6; dx <= 6; dx++) {
          if (Math.abs(dx) <= 2) continue;
          if (isDark(x + dx, cy, 202)) surrDark++;
        }
        surrRatios.push(surrDark / 8);
      }
      surrRatios.sort((a, b) => a - b);
      const cleanSurr = (surrRatios[0] + surrRatios[1] + surrRatios[2]) / 3;
      if (cleanSurr > 0.42) continue;

      staveVoteSum += fillRatio * Math.max(0.1, 1 - cleanSurr * 1.15);
    }

    const staveConsensus = staveVoteSum / staveSlices.length;

    // Also check inter-stave gaps (where section barlines connect vertically between staves)
    let gapHits = 0;
    let gapTotal = 0;
    for (let i = 0; i < staveSlices.length - 1; i++) {
      const gTop = staveSlices[i].sBot + 3;
      const gBot = staveSlices[i + 1].sTop - 3;
      if (gBot - gTop >= 6) {
        gapTotal++;
        const midGapY = Math.round((gTop + gBot) / 2);
        const centerDark =
          isDark(x, midGapY, 206) ||
          isDark(x - 1, midGapY, 206) ||
          isDark(x + 1, midGapY, 206);
        const leftClear = !isDark(x - 5, midGapY, 200);
        const rightClear = !isDark(x + 5, midGapY, 200);
        if (centerDark && leftClear && rightClear) {
          gapHits++;
        }
      }
    }
    const gapConsensus = gapTotal > 0 ? gapHits / gapTotal : 0;

    rawMultiStaveScore[x] = staveConsensus * 0.82 + gapConsensus * 0.18;
  }

  // Smooth column scores slightly (3px kernel) to merge 1px scan jitter across tall pages
  const colBarScore = new Float32Array(width);
  for (let x = scanStartX; x <= scanEndX; x++) {
    colBarScore[x] = Math.max(
      rawMultiStaveScore[x],
      0.25 * rawMultiStaveScore[x - 1] +
        0.5 * rawMultiStaveScore[x] +
        0.25 * rawMultiStaveScore[x + 1]
    );
  }

  // 3. Extract discrete barline peak candidates across the page
  const candidates: { xPx: number; score: number }[] = [];
  const minPeakScore = staveSlices.length >= 4 ? 0.32 : 0.42;

  for (let x = scanStartX; x <= scanEndX; x++) {
    if (colBarScore[x] < minPeakScore) continue;
    let bestX = x;
    let bestS = colBarScore[x];
    while (x + 1 <= scanEndX && colBarScore[x + 1] >= minPeakScore * 0.82) {
      x++;
      if (colBarScore[x] > bestS) {
        bestS = colBarScore[x];
        bestX = x;
      }
    }
    candidates.push({ xPx: bestX, score: bestS });
  }

  // Leftmost system barline (before Clef/Key/Time)
  const leftSystemBarPx =
    candidates.find(
      (c) => Math.abs(c.xPx - staffLeftPx) <= Math.max(18, width * 0.025) && c.score >= minPeakScore
    )?.xPx ?? staffLeftPx;

  // Rightmost system barline (end of last measure on page)
  const rightSystemBarPx =
    [...candidates]
      .reverse()
      .find(
        (c) =>
          Math.abs(c.xPx - staffRightPx) <= Math.max(24, width * 0.03) && c.score >= minPeakScore
      )?.xPx ?? staffRightPx;

  // Minimum measure width (3.6% of page width or 1.4x stave height, so narrow 1st/2nd bars on 9-bar pages are never skipped!)
  const minMeasureWidthPx = Math.max(
    Math.round(width * 0.036),
    Math.round(avgStaveHeightPx * 1.4)
  );

  // 4. Fast ~2ms initial estimate for `m1StartPx` (Divider #0) via preamble ink-valley gap.
  // Exact Clef / Key / Time Signature boundary & Concert Key reading run on demand via AI Vision in Step 3.
  const minFirstBarPx =
    leftSystemBarPx + Math.max(Math.round(avgStaveHeightPx * 1.9), Math.round(width * 0.055));
  const firstInteriorBarCandidate = candidates.find(
    (c) =>
      c.xPx >= minFirstBarPx &&
      c.xPx <= rightSystemBarPx - minMeasureWidthPx &&
      c.score >= minPeakScore * 1.05
  );

  const measure1RightPx =
    firstInteriorBarCandidate?.xPx ??
    Math.min(
      rightSystemBarPx,
      leftSystemBarPx + Math.max(Math.round(width * 0.25), Math.round(avgStaveHeightPx * 6))
    );

  // Measure non-staffline vertical ink density inside [leftSystemBarPx .. measure1RightPx]
  // to place the initial M.1 Start line in the clean whitespace valley after the Clef/Key preamble.
  const searchMinPx = Math.min(
    measure1RightPx - 8,
    leftSystemBarPx + Math.max(14, Math.round(avgStaveHeightPx * 1.1))
  );
  const searchMaxPx = Math.max(
    searchMinPx + 4,
    Math.min(
      measure1RightPx - Math.max(12, Math.round(minMeasureWidthPx * 0.65)),
      leftSystemBarPx + Math.max(Math.round(width * 0.14), Math.round(avgStaveHeightPx * 4.5))
    )
  );

  let m1StartPx = Math.round(leftSystemBarPx + Math.min(width * 0.065, avgStaveHeightPx * 2.2));
  if (searchMaxPx > searchMinPx + 4 && staveSlices.length > 0) {
    let bestValleyPx = m1StartPx;
    let lowestInk = Infinity;
    for (let x = searchMinPx; x <= searchMaxPx; x += 2) {
      let dark = 0;
      let total = 0;
      for (const st of staveSlices) {
        const y0 = Math.max(0, st.sTop - 2);
        const y1 = Math.min(height - 1, st.sBot + 2);
        for (let y = y0; y <= y1; y += 2) {
          // Skip horizontal staff lines
          if (st.localLines.some((ly) => Math.abs(ly - y) <= 1)) continue;
          const idx = (y * width + x) * 4;
          const lum = 0.299 * imgData[idx] + 0.587 * imgData[idx + 1] + 0.114 * imgData[idx + 2];
          if (lum < 210) dark++;
          total++;
        }
      }
      const density = total > 0 ? dark / total : 1;
      // Mild preference for staying closer to the preamble end rather than mid-measure rests
      const posBias = ((x - searchMinPx) / Math.max(1, searchMaxPx - searchMinPx)) * 0.03;
      const cost = density + posBias;
      if (cost < lowestInk) {
        lowestInk = cost;
        bestValleyPx = x;
      }
    }
    m1StartPx = bestValleyPx;
  }

  // Preserve the first interior barline untouched by ensuring m1StartPx leaves room before it
  if (firstInteriorBarCandidate) {
    const maxBeforeFirstBar = Math.max(
      leftSystemBarPx + 10,
      firstInteriorBarCandidate.xPx - Math.max(12, Math.round(minMeasureWidthPx * 0.74))
    );
    m1StartPx = Math.min(m1StartPx, maxBeforeFirstBar);
  }

  // 5. Select interior barlines between `m1StartPx` and `rightSystemBarPx`
  const interiorPool = candidates.filter(
    (c) =>
      c.xPx >= m1StartPx + minMeasureWidthPx * 0.72 &&
      c.xPx <= rightSystemBarPx - minMeasureWidthPx * 0.68
  );

  const selectedInteriorPx: number[] = [];
  const sortedByScore = [...interiorPool].sort((a, b) => b.score - a.score);
  for (const cand of sortedByScore) {
    if (cand.score < minPeakScore) break;
    const tooClose = selectedInteriorPx.some(
      (existingX) => Math.abs(existingX - cand.xPx) < minMeasureWidthPx * 0.85
    );
    if (!tooClose) {
      selectedInteriorPx.push(cand.xPx);
    }
  }
  selectedInteriorPx.sort((a, b) => a - b);

  const rawDividersPx = [m1StartPx, ...selectedInteriorPx, rightSystemBarPx];

  // Check if any span is > 1.85x the median measure span and has a valid secondary barline peak
  const spans: number[] = [];
  for (let i = 0; i < rawDividersPx.length - 1; i++) {
    spans.push(rawDividersPx[i + 1] - rawDividersPx[i]);
  }
  const sortedSpans = [...spans].sort((a, b) => a - b);
  const medianSpanPx =
    sortedSpans.length >= 2
      ? sortedSpans[Math.floor(sortedSpans.length * 0.45)]
      : width * 0.11;
  const unitBarWidthPx = Math.max(
    minMeasureWidthPx,
    Math.min(Math.round(width * 0.16), Math.round(medianSpanPx))
  );

  const finalDividersPx: number[] = [rawDividersPx[0]];
  for (let i = 0; i < rawDividersPx.length - 1; i++) {
    const a = rawDividersPx[i];
    const b = rawDividersPx[i + 1];
    const span = b - a;
    if (span > unitBarWidthPx * 1.85) {
      const subCount = Math.min(5, Math.max(2, Math.round(span / unitBarWidthPx)));
      for (let s = 1; s < subCount; s++) {
        const approxX = Math.round(a + (span * s) / subCount);
        const radius = Math.round(Math.min(width * 0.035, (span / subCount) * 0.32));
        let bestLocalX = approxX;
        let bestLocalScore = -1;
        for (
          let cx = Math.max(a + minMeasureWidthPx, approxX - radius);
          cx <= Math.min(b - minMeasureWidthPx, approxX + radius);
          cx++
        ) {
          if (colBarScore[cx] > bestLocalScore) {
            bestLocalScore = colBarScore[cx];
            bestLocalX = cx;
          }
        }
        if (bestLocalScore >= minPeakScore * 0.65) {
          finalDividersPx.push(bestLocalX);
        }
      }
    }
    finalDividersPx.push(b);
  }

  const systemLeftX = Math.max(
    10,
    Math.min(250, Math.round((leftSystemBarPx / Math.max(1, width)) * 1000))
  );
  const verticalDividers = finalDividersPx.map((xPx) =>
    Math.max(systemLeftX + 12, Math.min(992, Math.round((xPx / Math.max(1, width)) * 1000)))
  );

  return {
    systemLeftX,
    verticalDividers,
    staveHeaders: [],
    hasEnsembleTimeSignature: false,
  };
}

/**
 * Computes K + 1 Partifi-style horizontal divider lines (0..1000 scale) placed in the
 * midpoint whitespace gaps between adjacent staves, plus the mapped part staveIndex for each slice.
 */
export function computeAutoDividersFromStaves(
  pageNumber: number,
  primaryMusicPage: number,
  detectedStaveBands: StaveBand[],
  leftMarginLines: ReconstructedTextLine[],
  identifiedParts: {
    staveIndex: number;
    name: string;
    shortName: string;
    box_2d: [number, number, number, number];
    staveBand?: [number, number];
  }[],
  detectedVerticalDividers?: number[],
  detectedSystemLeftX?: number
): {
  dividers: number[];
  slicePartIds: number[];
  verticalDividers: number[];
  systemLeftX: number;
  intervals: { ymin: number; ymax: number; partId: number }[];
} {
  // Determine ordered vertical intervals [ymin, ymax] for each staff on this page
  let intervals: { ymin: number; ymax: number; partId: number }[] = [];

  if (pageNumber === primaryMusicPage && identifiedParts.length > 0) {
    if (detectedStaveBands.length === identifiedParts.length) {
      intervals = identifiedParts.map((p, idx) => ({
        ymin: detectedStaveBands[idx].ymin,
        ymax: detectedStaveBands[idx].ymax,
        partId: p.staveIndex,
      }));
    } else {
      intervals = identifiedParts.map((p) => {
        const ymin = p.staveBand ? p.staveBand[0] : p.box_2d[0];
        const ymax = p.staveBand ? p.staveBand[1] : p.box_2d[2];
        return { ymin, ymax, partId: p.staveIndex };
      });
    }
  } else if (detectedStaveBands.length >= 2) {
    intervals = detectedStaveBands.map((b, idx) => {
      const mappedPart = identifiedParts[idx]?.staveIndex ?? idx + 1;
      return { ymin: b.ymin, ymax: b.ymax, partId: mappedPart };
    });
  } else if (leftMarginLines.length >= 2) {
    intervals = leftMarginLines.map((l, idx) => {
      const mappedPart = identifiedParts[idx]?.staveIndex ?? idx + 1;
      return { ymin: l.box_2d[0], ymax: l.box_2d[2], partId: mappedPart };
    });
  } else if (identifiedParts.length > 0) {
    intervals = identifiedParts.map((p) => {
      const ymin = p.staveBand ? p.staveBand[0] : p.box_2d[0];
      const ymax = p.staveBand ? p.staveBand[1] : p.box_2d[2];
      return { ymin, ymax, partId: p.staveIndex };
    });
  }

  const defaultVertical =
    detectedVerticalDividers && detectedVerticalDividers.length >= 2
      ? [...detectedVerticalDividers]
      : [148, 280, 415, 550, 685, 820, 950];
  const defaultSystemLeftX = detectedSystemLeftX ?? 85;

  if (intervals.length === 0) {
    return {
      dividers: [100, 900],
      slicePartIds: [1],
      verticalDividers: defaultVertical,
      systemLeftX: defaultSystemLeftX,
      intervals: [{ ymin: 100, ymax: 900, partId: 1 }],
    };
  }

  // Sort top-to-bottom
  intervals.sort((a, b) => a.ymin - b.ymin);

  const count = intervals.length;
  const avgPitch =
    count > 1
      ? (intervals[count - 1].ymin - intervals[0].ymin) / (count - 1)
      : 32;
  const halfPitch = Math.max(10, Math.min(28, Math.round(avgPitch * 0.52)));

  const dividers: number[] = [];
  // Top divider above Stave #1
  dividers.push(Math.max(8, Math.round(intervals[0].ymin - halfPitch * 0.75)));

  // Interior dividers in the whitespace gap between the bottom of Stave i and the top of Stave i+1
  for (let i = 0; i < count - 1; i++) {
    const botCurr = intervals[i].ymax;
    const topNext = intervals[i + 1].ymin;
    const centerCurr = (intervals[i].ymin + intervals[i].ymax) / 2;
    const centerNext = (intervals[i + 1].ymin + intervals[i + 1].ymax) / 2;
    const midY =
      topNext > botCurr
        ? Math.round((botCurr + topNext) / 2)
        : Math.round((centerCurr + centerNext) / 2);
    // Ensure strictly increasing
    const safeY = Math.max(dividers[dividers.length - 1] + 6, midY);
    dividers.push(Math.min(992, safeY));
  }

  // Bottom divider below the last stave
  const bottomY = Math.max(
    dividers[dividers.length - 1] + 10,
    Math.min(992, Math.round(intervals[count - 1].ymax + halfPitch * 0.75))
  );
  dividers.push(bottomY);

  return {
    dividers,
    slicePartIds: intervals.map((it) => it.partId),
    verticalDividers: defaultVertical,
    systemLeftX: defaultSystemLeftX,
    intervals,
  };
}

/**
 * Re-runs pixel-level stave, whitespace valley gap, AND multi-stave vertical barline detection on a specific page's image.
 */
export async function reDetectPageGapsFromImage(
  pageData: RenderedPageData,
  primaryMusicPage: number,
  identifiedParts: {
    staveIndex: number;
    name: string;
    shortName: string;
    box_2d: [number, number, number, number];
    staveBand?: [number, number];
  }[]
): Promise<{
  dividers: number[];
  slicePartIds: number[];
  verticalDividers: number[];
  systemLeftX: number;
  detectedStaveBands: StaveBand[];
  staveHeaders: StaveHeaderDetection[];
  hasEnsembleTimeSignature: boolean;
}> {
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = reject;
    el.src = pageData.fullPageImage;
  });

  const canvas = document.createElement('canvas');
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    const fallback = computeAutoDividersFromStaves(
      pageData.pageNumber,
      primaryMusicPage,
      pageData.detectedStaveBands,
      pageData.leftMarginLines,
      identifiedParts,
      pageData.detectedVerticalDividers,
      pageData.detectedSystemLeftX
    );
    return {
      dividers: fallback.dividers,
      slicePartIds: fallback.slicePartIds,
      verticalDividers: fallback.verticalDividers,
      systemLeftX: fallback.systemLeftX,
      detectedStaveBands: pageData.detectedStaveBands,
      staveHeaders: pageData.detectedStaveHeaders ?? [],
      hasEnsembleTimeSignature: pageData.detectedHasTimeSignature ?? false,
    };
  }

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0);

  // Freshly detect all horizontal stave bands on this page's canvas
  const freshStaveBands = detectStavesFromCanvas(canvas);
  const effectiveBands =
    freshStaveBands.length >= 2 ? freshStaveBands : pageData.detectedStaveBands;

  // Freshly detect multi-stave vertical barlines + post-clef M.1 Start across the full page
  const freshVertical = detectVerticalBarlinesFromCanvas(canvas, effectiveBands);

  const base = computeAutoDividersFromStaves(
    pageData.pageNumber,
    primaryMusicPage,
    effectiveBands,
    pageData.leftMarginLines,
    identifiedParts,
    freshVertical.verticalDividers,
    freshVertical.systemLeftX
  );

  const { width, height } = canvas;
  const imgData = ctx.getImageData(0, 0, width, height).data;
  const xStart = Math.floor(width * 0.18);
  const xEnd = Math.floor(width * 0.88);
  const sampleCount = Math.max(1, Math.floor((xEnd - xStart) / 2));

  const rowInkRatio = (yPx: number): number => {
    const clampedY = Math.max(0, Math.min(height - 1, yPx));
    const rowOff = clampedY * width * 4;
    let dark = 0;
    for (let x = xStart; x < xEnd; x += 2) {
      const idx = rowOff + x * 4;
      const lum = 0.299 * imgData[idx] + 0.587 * imgData[idx + 1] + 0.114 * imgData[idx + 2];
      if (lum < 232) dark++;
    }
    return dark / sampleCount;
  };

  const refinedDividers = [...base.dividers];
  const intervals = base.intervals;

  // Refine each interior divider to sit in the minimum-ink whitespace valley between Stave i and Stave i+1
  for (let i = 0; i < intervals.length - 1; i++) {
    const gapTopNorm = intervals[i].ymax;
    const gapBotNorm = intervals[i + 1].ymin;
    if (gapBotNorm - gapTopNorm >= 4) {
      const yTopPx = Math.floor((gapTopNorm / 1000) * height);
      const yBotPx = Math.ceil((gapBotNorm / 1000) * height);
      const gapSpanPx = Math.max(2, yBotPx - yTopPx);
      const searchStartPx = yTopPx + Math.floor(gapSpanPx * 0.15);
      const searchEndPx = yBotPx - Math.floor(gapSpanPx * 0.15);
      const midPx = (yTopPx + yBotPx) / 2;

      let bestYPx = Math.round(midPx);
      let bestCost = Infinity;
      for (let y = searchStartPx; y <= searchEndPx; y++) {
        // 3-row vertical smoothing of ink density + gentle center bias
        const ink =
          0.25 * rowInkRatio(y - 1) +
          0.5 * rowInkRatio(y) +
          0.25 * rowInkRatio(y + 1);
        const distPenalty = (Math.abs(y - midPx) / (gapSpanPx * 0.5)) * 0.06;
        const cost = ink + distPenalty;
        if (cost < bestCost) {
          bestCost = cost;
          bestYPx = y;
        }
      }

      const candidateNorm = Math.round((bestYPx / height) * 1000);
      const prevY = refinedDividers[i];
      refinedDividers[i + 1] = Math.max(prevY + 6, Math.min(992, candidateNorm));
    }
  }

  // Ensure bottom divider stays strictly below last interior divider
  if (refinedDividers.length >= 2) {
    const lastIdx = refinedDividers.length - 1;
    refinedDividers[lastIdx] = Math.max(
      refinedDividers[lastIdx - 1] + 8,
      refinedDividers[lastIdx]
    );
  }

  return {
    dividers: refinedDividers,
    slicePartIds: base.slicePartIds,
    verticalDividers: freshVertical.verticalDividers,
    systemLeftX: freshVertical.systemLeftX,
    detectedStaveBands: effectiveBands,
    staveHeaders: freshVertical.staveHeaders,
    hasEnsembleTimeSignature: freshVertical.hasEnsembleTimeSignature,
  };
}

/**
 * Re-runs ONLY Clef & Key Signature (+ optional Time Signature) template matching across the
 * entirety of Measure 1 [currentSystemLeftX .. firstInteriorBarX] using each stave's exact
 * 5-line bounds inside the user's current horizontal dividers. Leaves all interior barlines untouched.
 */
export async function reDetectClefKeyHeaderFromImage(
  fullPageImage: string,
  currentHorizontalDividers: number[],
  currentSystemLeftX: number,
  firstInteriorBarX: number
): Promise<PageHeaderMatchResult> {
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = reject;
    el.src = fullPageImage;
  });

  const canvas = document.createElement('canvas');
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return {
      m1StartX: Math.min(firstInteriorBarX - 15, currentSystemLeftX + 60),
      m1StartPx: Math.round(((currentSystemLeftX + 60) / 1000) * img.width),
      widestStaveIndex: null,
      hasEnsembleTimeSignature: false,
      staveHeaders: [],
    };
  }

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0);

  const { width, height } = canvas;
  const imgData = ctx.getImageData(0, 0, width, height).data;

  // Measure horizontal staff-line density across the system body [22%..86%]
  const xMidStart = Math.floor(width * 0.22);
  const xMidEnd = Math.floor(width * 0.86);
  const xMidSamples = Math.max(1, Math.floor((xMidEnd - xMidStart) / 2));
  const rowLineRatio = new Float32Array(height);
  for (let y = 0; y < height; y++) {
    let dark = 0;
    const rowOff = y * width * 4;
    for (let x = xMidStart; x < xMidEnd; x += 2) {
      const idx = rowOff + x * 4;
      const lum = 0.299 * imgData[idx] + 0.587 * imgData[idx + 1] + 0.114 * imgData[idx + 2];
      if (lum < 220) dark++;
    }
    rowLineRatio[y] = dark / xMidSamples;
  }

  // Refine exact 5-line bounds inside each Step 2 horizontal stave slice
  const staveBounds: StavePixelBounds[] = [];
  if (currentHorizontalDividers.length >= 2) {
    for (let sIdx = 0; sIdx < currentHorizontalDividers.length - 1; sIdx++) {
      const rawTop = Math.max(2, Math.floor((currentHorizontalDividers[sIdx] / 1000) * height));
      const rawBot = Math.min(
        height - 3,
        Math.ceil((currentHorizontalDividers[sIdx + 1] / 1000) * height)
      );
      if (rawBot - rawTop < 8) continue;

      const localLines: number[] = [];
      for (let y = rawTop; y <= rawBot; y++) {
        if (rowLineRatio[y] >= 0.42) {
          localLines.push(y);
        }
      }
      if (localLines.length >= 2) {
        staveBounds.push({
          staveIndex: sIdx + 1,
          sTopPx: localLines[0],
          sBotPx: localLines[localLines.length - 1],
          staffLineRowsPx: localLines,
        });
      }
    }
  }

  // Fallback to automatic stave band detection if horizontal slices had no detected lines
  if (staveBounds.length === 0) {
    const autoBands = detectStavesFromCanvas(canvas);
    for (let i = 0; i < autoBands.length; i++) {
      const b = autoBands[i];
      const rawTop = Math.max(2, Math.floor((b.ymin / 1000) * height));
      const rawBot = Math.min(height - 3, Math.ceil((b.ymax / 1000) * height));
      const localLines: number[] = [];
      for (let y = rawTop; y <= rawBot; y++) {
        if (rowLineRatio[y] >= 0.42) localLines.push(y);
      }
      const sTopPx = localLines.length >= 2 ? localLines[0] : rawTop;
      const sBotPx = localLines.length >= 2 ? localLines[localLines.length - 1] : rawBot;
      staveBounds.push({
        staveIndex: b.staveNumber || i + 1,
        sTopPx,
        sBotPx,
        staffLineRowsPx: localLines,
      });
    }
  }

  const leftSystemBarPx = Math.max(
    4,
    Math.min(width - 30, Math.round((currentSystemLeftX / 1000) * width))
  );
  const firstInteriorBarPx = Math.max(
    leftSystemBarPx + 30,
    Math.min(width - 6, Math.round((firstInteriorBarX / 1000) * width))
  );

  return detectClefsAndKeySignaturesInMeasureOne(
    imgData,
    width,
    height,
    staveBounds,
    leftSystemBarPx,
    firstInteriorBarPx
  );
}

/**
 * Generates a lightweight zoomed-in Measure 1 crop [0 .. cropRightX] annotated with
 * top/bottom 0..1000 full-page X-coordinate rulers and #1..#N stave markers so Gemini Vision
 * can read the exact M.1 Start boundary and single Concert Pitch key signature in one fast call.
 */
export async function createMeasureOneHeaderAiCrop(
  fullPageImage: string,
  horizontalDividers: number[],
  systemLeftX: number,
  firstInteriorBarX: number
): Promise<{ cropImage: string; cropRightX: number }> {
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = reject;
    el.src = fullPageImage;
  });

  const cropRightX = Math.min(
    1000,
    Math.max(firstInteriorBarX + 35, systemLeftX + 180, 320)
  );
  const srcCropWidthPx = Math.max(120, Math.round((cropRightX / 1000) * img.width));

  const maxTargetHeight = 1300;
  const scale = Math.min(1.0, maxTargetHeight / Math.max(1, img.height));
  const outWidth = Math.max(220, Math.round(srcCropWidthPx * scale));
  const outHeight = Math.max(300, Math.round(img.height * scale));
  const rulerBandH = 26;

  const canvas = document.createElement('canvas');
  canvas.width = outWidth;
  canvas.height = outHeight + rulerBandH * 2;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return { cropImage: fullPageImage, cropRightX: 1000 };
  }

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Draw the cropped Measure 1 score region between the top and bottom rulers
  ctx.drawImage(
    img,
    0,
    0,
    srcCropWidthPx,
    img.height,
    0,
    rulerBandH,
    outWidth,
    outHeight
  );

  // Draw crisp 0..1000 full-page X-coordinate rulers along TOP and BOTTOM bands
  ctx.fillStyle = '#0F172A';
  ctx.fillRect(0, 0, outWidth, rulerBandH);
  ctx.fillRect(0, rulerBandH + outHeight, outWidth, rulerBandH);

  ctx.font = 'bold 10px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'center';

  for (let xNorm = 0; xNorm <= cropRightX; xNorm += 25) {
    const xPx = Math.round((xNorm / cropRightX) * outWidth);
    const isMajor = xNorm % 50 === 0;

    // Subtle vertical hairline guide across score so AI can read exact X alignment
    ctx.strokeStyle = isMajor ? 'rgba(245, 158, 11, 0.24)' : 'rgba(148, 163, 184, 0.12)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(xPx + 0.5, rulerBandH);
    ctx.lineTo(xPx + 0.5, rulerBandH + outHeight);
    ctx.stroke();

    // Top ruler tick & label
    ctx.strokeStyle = isMajor ? '#FBBF24' : '#64748B';
    ctx.beginPath();
    ctx.moveTo(xPx + 0.5, rulerBandH - (isMajor ? 9 : 5));
    ctx.lineTo(xPx + 0.5, rulerBandH);
    ctx.stroke();

    // Bottom ruler tick & label
    ctx.beginPath();
    ctx.moveTo(xPx + 0.5, rulerBandH + outHeight);
    ctx.lineTo(xPx + 0.5, rulerBandH + outHeight + (isMajor ? 9 : 5));
    ctx.stroke();

    if (isMajor && xNorm > 0 && xNorm < cropRightX - 10) {
      ctx.fillStyle = '#FDE68A';
      ctx.textBaseline = 'top';
      ctx.fillText(String(xNorm), xPx, 4);
      ctx.textBaseline = 'bottom';
      ctx.fillText(String(xNorm), xPx, canvas.height - 4);
    }
  }

  // Draw small #1..#N stave tags along the far left margin
  const numStaves = Math.max(0, horizontalDividers.length - 1);
  ctx.font = 'bold 10px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (let i = 0; i < numStaves; i++) {
    const midYNorm = (horizontalDividers[i] + horizontalDividers[i + 1]) * 0.5;
    const yPx = rulerBandH + Math.round((midYNorm / 1000) * outHeight);
    ctx.fillStyle = 'rgba(217, 119, 6, 0.9)';
    ctx.fillRect(2, yPx - 7, 22, 14);
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText(`#${i + 1}`, 4, yPx);
  }

  return {
    cropImage: canvas.toDataURL('image/jpeg', 0.84),
    cropRightX,
  };
}


// LRU cache of decoded full-page HTMLImageElements so slicing 15+ instrument staves
// from the same page decodes the full-page JPEG only once instead of once per instrument.
const DECODED_PAGE_IMAGE_CACHE = new Map<string, HTMLImageElement>();
const MAX_DECODED_PAGE_CACHE = 12;

async function getDecodedPageImage(fullPageImage: string): Promise<HTMLImageElement> {
  const cached = DECODED_PAGE_IMAGE_CACHE.get(fullPageImage);
  if (cached) {
    // Refresh LRU recency
    DECODED_PAGE_IMAGE_CACHE.delete(fullPageImage);
    DECODED_PAGE_IMAGE_CACHE.set(fullPageImage, cached);
    return cached;
  }
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = reject;
    el.src = fullPageImage;
  });
  DECODED_PAGE_IMAGE_CACHE.set(fullPageImage, img);
  if (DECODED_PAGE_IMAGE_CACHE.size > MAX_DECODED_PAGE_CACHE) {
    const oldestKey = DECODED_PAGE_IMAGE_CACHE.keys().next().value;
    if (oldestKey !== undefined) DECODED_PAGE_IMAGE_CACHE.delete(oldestKey);
  }
  return img;
}

/**
 * Crops a horizontal stave strip [ymin..ymax] (0..1000 scale) from a rendered page image data URL.
 */
export async function cropHorizontalStaveStrip(
  fullPageImage: string,
  yminNorm: number,
  ymaxNorm: number
): Promise<string> {
  const img = await getDecodedPageImage(fullPageImage);

  const yStartPx = Math.max(0, Math.floor((yminNorm / 1000) * img.height));
  const yEndPx = Math.min(img.height, Math.ceil((ymaxNorm / 1000) * img.height));
  const sliceHeightPx = Math.max(12, yEndPx - yStartPx);

  const canvas = document.createElement('canvas');
  canvas.width = img.width;
  canvas.height = sliceHeightPx;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(
      img,
      0,
      yStartPx,
      img.width,
      sliceHeightPx,
      0,
      0,
      img.width,
      sliceHeightPx
    );
  }
  return canvas.toDataURL('image/jpeg', 0.88);
}

/**
 * Retains the PDFDocumentProxy in browser memory across Stage 1 and Stage 2 so any page
 * can be rendered, auto-divided into staves, or sliced into Partifi strips on demand.
 */
export class ScorePdfSession {
  public pdfDoc: any | null;
  public pageCount: number;
  public pageCache: Map<number, RenderedPageData> = new Map();
  public thumbnailCache: Map<number, string> = new Map();
  private inFlightPages: Map<number, Promise<RenderedPageData>> = new Map();
  private inFlightThumbnails: Map<number, Promise<string>> = new Map();

  constructor(pdfDoc: any | null, pageCount: number, initialPage?: RenderedPageData) {
    this.pdfDoc = pdfDoc;
    this.pageCount = pageCount;
    if (initialPage) {
      this.pageCache.set(initialPage.pageNumber, initialPage);
      this.thumbnailCache.set(initialPage.pageNumber, initialPage.fullPageImage);
    }
  }

  public prefetchPage(pageNumber: number): void {
    if (!this.pdfDoc) return;
    if (pageNumber < 1 || pageNumber > this.pageCount) return;
    if (this.pageCache.has(pageNumber) || this.inFlightPages.has(pageNumber)) return;
    void this.getRenderedPage(pageNumber).catch(() => {});
  }

  public async getPageThumbnail(pageNumber: number): Promise<string> {
    const validPage = Math.max(1, Math.min(this.pageCount, pageNumber));
    if (this.thumbnailCache.has(validPage)) {
      return this.thumbnailCache.get(validPage)!;
    }
    if (this.pageCache.has(validPage)) {
      const fullImg = this.pageCache.get(validPage)!.fullPageImage;
      this.thumbnailCache.set(validPage, fullImg);
      return fullImg;
    }

    const existingThumb = this.inFlightThumbnails.get(validPage);
    if (existingThumb) {
      return existingThumb;
    }

    if (!this.pdfDoc) {
      const fallback = this.pageCache.get(1)?.fullPageImage || '';
      return fallback;
    }

    const thumbPromise = (async (): Promise<string> => {
      const page = await this.pdfDoc.getPage(validPage);
      const baseVp = page.getViewport({ scale: 1.0 });
      const thumbScale = Math.min(1.0, Math.max(0.45, 460 / Math.max(1, baseVp.width)));
      const viewport = page.getViewport({ scale: thumbScale });

      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Could not initialize 2D canvas context for thumbnail');

      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await (page.render({ canvasContext: ctx, viewport, canvas } as any)).promise;

      const dataUrl = canvas.toDataURL('image/jpeg', 0.78);
      this.thumbnailCache.set(validPage, dataUrl);
      return dataUrl;
    })();

    this.inFlightThumbnails.set(validPage, thumbPromise);
    try {
      return await thumbPromise;
    } finally {
      this.inFlightThumbnails.delete(validPage);
    }
  }

  public async getRenderedPage(pageNumber: number): Promise<RenderedPageData> {
    const validPage = Math.max(1, Math.min(this.pageCount, pageNumber));
    if (this.pageCache.has(validPage)) {
      return this.pageCache.get(validPage)!;
    }

    const existingPromise = this.inFlightPages.get(validPage);
    if (existingPromise) {
      return existingPromise;
    }

    if (!this.pdfDoc) {
      throw new Error('No multi-page PDF document available.');
    }

    const renderPromise = (async (): Promise<RenderedPageData> => {
      const page = await this.pdfDoc.getPage(validPage);
      const extracted = await extractStructuredLinesFromPage(page, validPage);

      const baseVp = page.getViewport({ scale: 1.0 });
      const displayScale = Math.min(2.1, Math.max(1.35, 1750 / Math.max(baseVp.width, baseVp.height)));
      const viewport = page.getViewport({ scale: displayScale });

      const canvas = document.createElement('canvas');
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Could not initialize 2D canvas context');

      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await (page.render({ canvasContext: ctx, viewport, canvas } as any)).promise;

      const fullPageImage = canvas.toDataURL('image/jpeg', 0.85);
      const detectedStaveBands = detectStavesFromCanvas(canvas);
      const verticalInfo = detectVerticalBarlinesFromCanvas(canvas, detectedStaveBands);

      const rendered: RenderedPageData = {
        pageNumber: validPage,
        width: canvas.width,
        height: canvas.height,
        fullPageImage,
        leftMarginLines: extracted.leftMarginLabels,
        detectedStaveBands,
        detectedVerticalDividers: verticalInfo.verticalDividers,
        detectedSystemLeftX: verticalInfo.systemLeftX,
        detectedStaveHeaders: verticalInfo.staveHeaders,
        detectedHasTimeSignature: verticalInfo.hasEnsembleTimeSignature,
      };

      this.pageCache.set(validPage, rendered);
      if (!this.thumbnailCache.has(validPage)) {
        this.thumbnailCache.set(validPage, fullPageImage);
      }
      return rendered;
    })();

    this.inFlightPages.set(validPage, renderPromise);
    try {
      return await renderPromise;
    } finally {
      this.inFlightPages.delete(validPage);
    }
  }
}

export async function createLeftHalfAiCropFromImageDataUrl(
  fullPageImage: string,
  detectedStaveBands: StaveBand[]
): Promise<string> {
  const img = await getDecodedPageImage(fullPageImage);
  const canvas = document.createElement('canvas');
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0);
  }
  return createLeftHalfAiCropFromCanvas(canvas, detectedStaveBands);
}

async function renderPageToImagesAndStaves(page: any): Promise<{
  width: number;
  height: number;
  fullPageImage: string;
  aiScanImage: string;
  detectedStaveBands: StaveBand[];
  detectedVerticalDividers: number[];
  detectedSystemLeftX: number;
  detectedStaveHeaders: StaveHeaderDetection[];
  detectedHasTimeSignature: boolean;
}> {
  const baseVp = page.getViewport({ scale: 1.0 });
  const displayScale = Math.min(2.1, Math.max(1.35, 1750 / Math.max(baseVp.width, baseVp.height)));
  const viewport = page.getViewport({ scale: displayScale });

  const canvas = document.createElement('canvas');
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not initialize 2D canvas context');

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await (page.render({ canvasContext: ctx, viewport, canvas } as any)).promise;

  const fullPageImage = canvas.toDataURL('image/jpeg', 0.85);
  const detectedStaveBands = detectStavesFromCanvas(canvas);
  const verticalInfo = detectVerticalBarlinesFromCanvas(canvas, detectedStaveBands);
  const aiScanImage = createLeftHalfAiCropFromCanvas(canvas, detectedStaveBands);

  return {
    width: canvas.width,
    height: canvas.height,
    fullPageImage,
    aiScanImage,
    detectedStaveBands,
    detectedVerticalDividers: verticalInfo.verticalDividers,
    detectedSystemLeftX: verticalInfo.systemLeftX,
    detectedStaveHeaders: verticalInfo.staveHeaders,
    detectedHasTimeSignature: verticalInfo.hasEnsembleTimeSignature,
  };
}

export async function extractFirstInstrumentPageFromPdf(
  file: File | Blob,
  onProgress?: (status: string, progressPct: number) => void
): Promise<FirstInstrumentPagePayload> {
  onProgress?.('Opening PDF stream...', 10);
  const arrayBuffer = await file.arrayBuffer();
  const bytes = new Uint8Array(arrayBuffer);

  const loadingTask = pdfjsLib.getDocument({
    data: bytes,
    disableAutoFetch: false,
    disableStream: false,
  });
  const pdfDoc = await loadingTask.promise;
  const pageCount = pdfDoc.numPages;

  let pdfMeta: FirstInstrumentPagePayload['pdfMeta'] = {};
  try {
    const meta = await pdfDoc.getMetadata();
    if (meta?.info) {
      const info = meta.info as any;
      pdfMeta = {
        title: info.Title || undefined,
        author: info.Author || undefined,
        subject: info.Subject || undefined,
        creator: info.Creator || undefined,
      };
    }
  } catch {
    // ignore metadata errors
  }

  const maxPagesToProbe = Math.min(pageCount, 25);
  for (let pageNum = 1; pageNum <= maxPagesToProbe; pageNum++) {
    onProgress?.(
      `Checking Page ${pageNum} of ${pageCount} for instruments...`,
      Math.min(55, 15 + pageNum * 8)
    );

    const page = await pdfDoc.getPage(pageNum);
    const extracted = await extractStructuredLinesFromPage(page, pageNum);
    const matchedInstruments = extracted.leftMarginLabels.filter((l) =>
      looksLikeInstrumentLabel(l.text)
    );

    if (matchedInstruments.length >= 1) {
      onProgress?.(`Found instruments on Page ${pageNum}. Rendering left-half (50%) crop for AI...`, 65);
      const rendered = await renderPageToImagesAndStaves(page);
      const session = new ScorePdfSession(pdfDoc, pageCount, {
        pageNumber: pageNum,
        width: rendered.width,
        height: rendered.height,
        fullPageImage: rendered.fullPageImage,
        leftMarginLines: extracted.leftMarginLabels,
        detectedStaveBands: rendered.detectedStaveBands,
        detectedVerticalDividers: rendered.detectedVerticalDividers,
        detectedSystemLeftX: rendered.detectedSystemLeftX,
        detectedStaveHeaders: rendered.detectedStaveHeaders,
        detectedHasTimeSignature: rendered.detectedHasTimeSignature,
      });

      return {
        pageNumber: pageNum,
        pageCount,
        width: rendered.width,
        height: rendered.height,
        fullPageImage: rendered.fullPageImage,
        aiScanImage: rendered.aiScanImage,
        leftMarginLines: extracted.leftMarginLabels,
        detectedStaveBands: rendered.detectedStaveBands,
        detectedVerticalDividers: rendered.detectedVerticalDividers,
        detectedSystemLeftX: rendered.detectedSystemLeftX,
        detectedStaveHeaders: rendered.detectedStaveHeaders,
        detectedHasTimeSignature: rendered.detectedHasTimeSignature,
        pdfMeta,
        session,
      };
    }

    const rendered = await renderPageToImagesAndStaves(page);
    if (rendered.detectedStaveBands.length >= 2 || pageNum === pageCount) {
      onProgress?.(`Found musical staves on Page ${pageNum}. Rendering left-half (50%) crop for AI...`, 65);
      const session = new ScorePdfSession(pdfDoc, pageCount, {
        pageNumber: pageNum,
        width: rendered.width,
        height: rendered.height,
        fullPageImage: rendered.fullPageImage,
        leftMarginLines: extracted.leftMarginLabels,
        detectedStaveBands: rendered.detectedStaveBands,
        detectedVerticalDividers: rendered.detectedVerticalDividers,
        detectedSystemLeftX: rendered.detectedSystemLeftX,
        detectedStaveHeaders: rendered.detectedStaveHeaders,
        detectedHasTimeSignature: rendered.detectedHasTimeSignature,
      });

      return {
        pageNumber: pageNum,
        pageCount,
        width: rendered.width,
        height: rendered.height,
        fullPageImage: rendered.fullPageImage,
        aiScanImage: rendered.aiScanImage,
        leftMarginLines: extracted.leftMarginLabels,
        detectedStaveBands: rendered.detectedStaveBands,
        detectedVerticalDividers: rendered.detectedVerticalDividers,
        detectedSystemLeftX: rendered.detectedSystemLeftX,
        detectedStaveHeaders: rendered.detectedStaveHeaders,
        detectedHasTimeSignature: rendered.detectedHasTimeSignature,
        pdfMeta,
        session,
      };
    }
  }

  const page1 = await pdfDoc.getPage(1);
  const extracted1 = await extractStructuredLinesFromPage(page1, 1);
  const rendered1 = await renderPageToImagesAndStaves(page1);
  const session1 = new ScorePdfSession(pdfDoc, pageCount, {
    pageNumber: 1,
    width: rendered1.width,
    height: rendered1.height,
    fullPageImage: rendered1.fullPageImage,
    leftMarginLines: extracted1.leftMarginLabels,
    detectedStaveBands: rendered1.detectedStaveBands,
    detectedVerticalDividers: rendered1.detectedVerticalDividers,
    detectedSystemLeftX: rendered1.detectedSystemLeftX,
    detectedStaveHeaders: rendered1.detectedStaveHeaders,
    detectedHasTimeSignature: rendered1.detectedHasTimeSignature,
  });

  return {
    pageNumber: 1,
    pageCount,
    width: rendered1.width,
    height: rendered1.height,
    fullPageImage: rendered1.fullPageImage,
    aiScanImage: rendered1.aiScanImage,
    leftMarginLines: extracted1.leftMarginLabels,
    detectedStaveBands: rendered1.detectedStaveBands,
    detectedVerticalDividers: rendered1.detectedVerticalDividers,
    detectedSystemLeftX: rendered1.detectedSystemLeftX,
    detectedStaveHeaders: rendered1.detectedStaveHeaders,
    detectedHasTimeSignature: rendered1.detectedHasTimeSignature,
    pdfMeta,
    session: session1,
  };
}

export interface SoloRenderedPage {
  pageNumber: number;
  imageDataUrl: string;
  width: number;
  height: number;
}

/**
 * Renders every page of a solo score PDF into crisp full-page JPEG images (~1920px wide,
 * matching homr's native processing width) without cropping or orchestral stave slicing.
 */
export async function renderPdfPagesForSolo(
  file: File,
  onProgress?: (current: number, total: number) => void
): Promise<SoloRenderedPage[]> {
  const arrayBuffer = await file.arrayBuffer();
  const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer });
  const pdfDoc = await loadingTask.promise;
  const pageCount = pdfDoc.numPages;
  const pages: SoloRenderedPage[] = [];

  try {
    for (let p = 1; p <= pageCount; p++) {
      onProgress?.(p, pageCount);
      const page = await pdfDoc.getPage(p);
      const baseViewport = page.getViewport({ scale: 1.0 });
      // Target ~1920px width (homr's native width) while capping excessive canvas size
      const targetScale = Math.min(3.0, Math.max(1.5, 1920 / Math.max(1, baseViewport.width)));
      const viewport = page.getViewport({ scale: targetScale });

      const canvas = document.createElement('canvas');
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) continue;

      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      await page.render({ canvasContext: ctx, viewport, canvas } as any).promise;
      pages.push({
        pageNumber: p,
        imageDataUrl: canvas.toDataURL('image/jpeg', 0.92),
        width: canvas.width,
        height: canvas.height,
      });
    }
  } finally {
    await pdfDoc.destroy().catch(() => {});
  }

  return pages;
}

/**
 * Reopens a ScorePdfSession directly from a persisted PDF or single-image Blob
 * so saved projects resume immediately without re-running AI part identification.
 */
export async function openScorePdfSessionFromBlob(
  fileBlob: Blob,
  fileName: string,
  initialPage?: RenderedPageData
): Promise<ScorePdfSession> {
  const isPdf =
    fileBlob.type === 'application/pdf' || fileName.toLowerCase().endsWith('.pdf');
  if (isPdf) {
    const arrayBuffer = await fileBlob.arrayBuffer();
    const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer });
    const pdfDoc = await loadingTask.promise;
    return new ScorePdfSession(pdfDoc, pdfDoc.numPages, initialPage);
  }
  return new ScorePdfSession(null, 1, initialPage);
}


