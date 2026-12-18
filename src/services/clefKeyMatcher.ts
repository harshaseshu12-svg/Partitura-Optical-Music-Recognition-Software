/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * In-Browser Clef & Key Signature Header Matcher (OpenCV-equivalent TM_CCOEFF_NORMED).
 * Operates strictly on each stave's exact 5-line bounds [L5..L1] across the entirety of Measure 1
 * to classify clefs, count canonical key-signature sharps/flats, detect optional time signatures,
 * and snap Divider #0 (M.1 Start) cleanly past the widest header across the ensemble.
 */

export type DetectedClefType = 'treble' | 'bass' | 'alto' | 'tenor' | 'percussion' | 'unknown';
export type AccidentalFamily = 'sharp' | 'flat' | 'none';

export interface StavePixelBounds {
  staveIndex: number; // 1-based top-to-bottom on page
  sTopPx: number;     // Exact L5 (top staff line) pixel Y
  sBotPx: number;     // Exact L1 (bottom staff line) pixel Y
  staffLineRowsPx: number[]; // Detected horizontal staff-line Y rows inside [sTopPx..sBotPx]
}

export interface StaveHeaderDetection {
  staveIndex: number;
  exactLinesYNorm: [number, number]; // [L5_top, L1_bottom] in 0..1000
  clef: DetectedClefType;
  clefScore: number; // 0..1 NCC correlation score
  clefRightX: number; // 0..1000 right edge of clef glyph
  accidentalType: AccidentalFamily;
  accidentalCount: number; // 0..7
  keyLabel: string; // e.g. "3♭ · Eb/Cm", "2♯ · D/Bm", "0 · C/Am", "Unpitched"
  keyRightX: number; // 0..1000 right edge of key signature (or clefRightX if 0 acc.)
  hasTimeSignature: boolean;
  headerEndX: number; // 0..1000 right edge of full Clef + Key (+ Time) header for this stave
  isWidestHeader: boolean;
}

export interface PageHeaderMatchResult {
  m1StartX: number; // 0..1000 snapped Divider #0 right past the widest header
  m1StartPx: number;
  widestStaveIndex: number | null;
  hasEnsembleTimeSignature: boolean;
  staveHeaders: StaveHeaderDetection[];
}

interface GlyphTemplate {
  width: number;
  height: number;
  /** Zero-mean Float32Array of ink values [0..1] minus mean */
  centered: Float32Array;
  /** L2 norm of centered template: sqrt(sum(centered^2)) */
  norm: number;
  /** Offset from template top to the stave's L5 (top line) or anchor Y */
  anchorOffsetY: number;
}

interface TemplateSet {
  staffHeightPx: number;
  sp: number;
  treble: GlyphTemplate;
  bass: GlyphTemplate;
  alto: GlyphTemplate;
  tenor: GlyphTemplate;
  percBars: GlyphTemplate;
  percBox: GlyphTemplate;
  sharp: GlyphTemplate;
  flat: GlyphTemplate;
}

const templateCache = new Map<number, TemplateSet>();

const SHARP_KEY_NAMES = [
  '0 · C/Am',
  '1♯ · G/Em',
  '2♯ · D/Bm',
  '3♯ · A/F♯m',
  '4♯ · E/C♯m',
  '5♯ · B/G♯m',
  '6♯ · F♯/D♯m',
  '7♯ · C♯/A♯m',
];

const FLAT_KEY_NAMES = [
  '0 · C/Am',
  '1♭ · F/Dm',
  '2♭ · B♭/Gm',
  '3♭ · E♭/Cm',
  '4♭ · A♭/Fm',
  '5♭ · D♭/B♭m',
  '6♭ · G♭/E♭m',
  '7♭ · C♭/A♭m',
];

/**
 * Canonical diatonic staff steps (L1=0, S1=1, L2=2, S2=3, L3=4, S3=5, L4=6, S4=7, L5=8, above L5=9)
 * for key signature sharps (F-C-G-D-A-E-B) and flats (B-E-A-D-G-C-F) per clef.
 */
const CANONICAL_SHARP_STEPS: Record<Exclude<DetectedClefType, 'percussion' | 'unknown'>, number[]> = {
  treble: [8, 5, 9, 6, 3, 7, 4], // F5, C5, G5, D5, A4, E5, B4
  bass:   [6, 3, 7, 4, 1, 5, 2], // F3, C3, G3, D3, A2, E3, B2
  alto:   [7, 4, 8, 5, 2, 6, 3], // F4, C4, G4, D4, A3, E4, B3
  tenor:  [2, 6, 3, 7, 4, 8, 5], // F3, C4, G3, D4, A3, E4, B3
};

const CANONICAL_FLAT_STEPS: Record<Exclude<DetectedClefType, 'percussion' | 'unknown'>, number[]> = {
  treble: [4, 7, 3, 6, 2, 5, 1], // B4, E5, A4, D5, G4, C5, F4
  bass:   [2, 5, 1, 4, 0, 3, -1], // B2, E3, A2, D3, G2, C3, F2
  alto:   [3, 6, 2, 5, 1, 4, 0], // B3, E4, A3, D4, G3, C4, F3
  tenor:  [5, 8, 4, 7, 3, 6, 2], // B3, E4, A3, D4, G3, C4, F3
};

export function formatKeySignatureLabel(
  clef: DetectedClefType,
  family: AccidentalFamily,
  count: number
): string {
  if (clef === 'percussion') return 'Unpitched';
  const clamped = Math.max(0, Math.min(7, count));
  if (clamped === 0 || family === 'none') return '0 · C/Am';
  return family === 'sharp' ? SHARP_KEY_NAMES[clamped] : FLAT_KEY_NAMES[clamped];
}

export function formatClefDisplayName(clef: DetectedClefType): string {
  switch (clef) {
    case 'treble':
      return 'Treble';
    case 'bass':
      return 'Bass';
    case 'alto':
      return 'Alto';
    case 'tenor':
      return 'Tenor';
    case 'percussion':
      return 'Perc.';
    default:
      return 'Unknown';
  }
}

/**
 * Rasterizes a procedural vector glyph onto an offscreen canvas and compiles it into
 * a zero-mean L2-normalized template suitable for OpenCV-style TM_CCOEFF_NORMED matching.
 */
function buildTemplateFromCanvas(
  width: number,
  height: number,
  anchorOffsetY: number,
  drawFn: (ctx: CanvasRenderingContext2D, w: number, h: number) => void
): GlyphTemplate {
  const w = Math.max(5, Math.round(width));
  const h = Math.max(5, Math.round(height));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = '#000000';
  ctx.fillStyle = '#000000';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  drawFn(ctx, w, h);

  const rgba = ctx.getImageData(0, 0, w, h).data;
  const n = w * h;
  const raw = new Float32Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const lum = (0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2]) / 255;
    const ink = 1.0 - lum;
    raw[i] = ink;
    sum += ink;
  }
  const mean = sum / n;
  const centered = new Float32Array(n);
  let sqSum = 0;
  for (let i = 0; i < n; i++) {
    const d = raw[i] - mean;
    centered[i] = d;
    sqSum += d * d;
  }
  return {
    width: w,
    height: h,
    centered,
    norm: Math.sqrt(sqSum) || 1e-6,
    anchorOffsetY,
  };
}

/**
 * Generates and caches a complete set of canonical music glyph templates scaled directly to
 * `staffHeightPx` (exact L5-to-L1 pixel distance = 4 staff spaces).
 */
function getTemplatesForStaffHeight(rawStaffHeightPx: number): TemplateSet {
  const staffHeightPx = Math.max(12, Math.min(120, Math.round(rawStaffHeightPx)));
  const cached = templateCache.get(staffHeightPx);
  if (cached) return cached;

  const sp = staffHeightPx / 4; // 1 staff space in pixels
  const thin = Math.max(1.0, sp * 0.17);
  const med = Math.max(1.3, sp * 0.28);
  const thick = Math.max(1.8, sp * 0.42);

  // 1. Treble Clef (G-Clef): spans ~1.55 sp above L5 to ~1.35 sp below L1
  const treblePadTop = Math.round(sp * 1.55);
  const treblePadBot = Math.round(sp * 1.35);
  const trebleH = staffHeightPx + treblePadTop + treblePadBot;
  const trebleW = Math.max(9, Math.round(sp * 2.55));
  const treble = buildTemplateFromCanvas(trebleW, trebleH, treblePadTop, (ctx, w) => {
    const topL5 = treblePadTop;
    const cx = w * 0.52;
    // Central descending stem from top loop through bottom hook
    ctx.lineWidth = thin;
    ctx.beginPath();
    ctx.moveTo(cx + sp * 0.08, topL5 - sp * 1.25);
    ctx.lineTo(cx + sp * 0.02, topL5 + sp * 4.85);
    ctx.stroke();

    // Top teardrop loop above L5
    ctx.lineWidth = med;
    ctx.beginPath();
    ctx.moveTo(cx + sp * 0.06, topL5 + sp * 0.45);
    ctx.bezierCurveTo(
      cx - sp * 0.35, topL5 - sp * 0.65,
      cx - sp * 0.1, topL5 - sp * 1.45,
      cx + sp * 0.22, topL5 - sp * 1.35
    );
    ctx.bezierCurveTo(
      cx + sp * 0.52, topL5 - sp * 1.15,
      cx + sp * 0.45, topL5 - sp * 0.1,
      cx - sp * 0.38, topL5 + sp * 1.05
    );
    ctx.stroke();

    // Main lower belly curving around L2 (G4 = topL5 + 3*sp)
    ctx.lineWidth = med;
    ctx.beginPath();
    ctx.moveTo(cx - sp * 0.38, topL5 + sp * 1.05);
    ctx.bezierCurveTo(
      cx - sp * 1.05, topL5 + sp * 1.95,
      cx - sp * 1.02, topL5 + sp * 3.85,
      cx + sp * 0.12, topL5 + sp * 3.9
    );
    ctx.bezierCurveTo(
      cx + sp * 0.95, topL5 + sp * 3.85,
      cx + sp * 0.98, topL5 + sp * 2.15,
      cx + sp * 0.08, topL5 + sp * 2.15
    );
    ctx.bezierCurveTo(
      cx - sp * 0.48, topL5 + sp * 2.2,
      cx - sp * 0.45, topL5 + sp * 3.05,
      cx - sp * 0.08, topL5 + sp * 3.25
    );
    ctx.stroke();

    // Bottom curl & dot below L1
    ctx.lineWidth = thin;
    ctx.beginPath();
    ctx.moveTo(cx + sp * 0.02, topL5 + sp * 4.85);
    ctx.bezierCurveTo(
      cx - sp * 0.02, topL5 + sp * 5.25,
      cx - sp * 0.55, topL5 + sp * 5.25,
      cx - sp * 0.55, topL5 + sp * 4.85
    );
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx - sp * 0.46, topL5 + sp * 4.82, Math.max(1.2, sp * 0.24), 0, Math.PI * 2);
    ctx.fill();
  });

  // 2. Bass Clef (F-Clef): spans strictly within [L5 .. L1]
  const bassPad = Math.max(2, Math.round(sp * 0.25));
  const bassH = staffHeightPx + bassPad * 2;
  const bassW = Math.max(9, Math.round(sp * 2.8));
  const bass = buildTemplateFromCanvas(bassW, bassH, bassPad, (ctx) => {
    const topL5 = bassPad;
    const dotX = sp * 0.55;
    const dotY = topL5 + sp * 1.0; // L4 (F3)
    // Starting bulb on L4
    ctx.beginPath();
    ctx.arc(dotX, dotY, Math.max(1.4, sp * 0.36), 0, Math.PI * 2);
    ctx.fill();

    // Sweeping C-curve from L4 up to L5 and down to L1
    ctx.lineWidth = thick;
    ctx.beginPath();
    ctx.moveTo(dotX - sp * 0.1, dotY);
    ctx.bezierCurveTo(
      dotX - sp * 0.2, topL5 + sp * 0.05,
      dotX + sp * 1.45, topL5 - sp * 0.08,
      dotX + sp * 1.45, topL5 + sp * 1.25
    );
    ctx.bezierCurveTo(
      dotX + sp * 1.45, topL5 + sp * 2.35,
      dotX + sp * 0.75, topL5 + sp * 3.15,
      dotX - sp * 0.25, topL5 + sp * 3.65
    );
    ctx.stroke();

    // Iconic twin colon dots in S4 (topL5 + 0.5*sp) and S3 (topL5 + 1.5*sp)
    const colonX = dotX + sp * 1.92;
    const colonR = Math.max(1.1, sp * 0.21);
    ctx.beginPath();
    ctx.arc(colonX, topL5 + sp * 0.5, colonR, 0, Math.PI * 2);
    ctx.arc(colonX, topL5 + sp * 1.5, colonR, 0, Math.PI * 2);
    ctx.fill();
  });

  // 3. Alto Clef (C-Clef centered on L3) & Tenor Clef (C-Clef centered on L4)
  const buildCClef = (centerStepFromTopSp: number): GlyphTemplate => {
    const padTop = Math.max(2, Math.round(sp * 0.9));
    const padBot = Math.max(2, Math.round(sp * 0.3));
    const h = staffHeightPx + padTop + padBot;
    const w = Math.max(9, Math.round(sp * 2.6));
    return buildTemplateFromCanvas(w, h, padTop, (ctx) => {
      const topL5 = padTop;
      const cy = topL5 + sp * centerStepFromTopSp;
      const yTop = cy - sp * 2.0;
      const yBot = cy + sp * 2.0;

      // Left thick bar
      ctx.fillRect(sp * 0.22, yTop, Math.max(1.6, sp * 0.42), yBot - yTop);
      // Inner thin parallel bar
      ctx.fillRect(sp * 0.82, yTop, Math.max(1.0, sp * 0.16), yBot - yTop);

      // Upper and lower symmetrical B-brackets meeting at cy
      ctx.lineWidth = med;
      ctx.beginPath();
      ctx.moveTo(sp * 1.05, cy - sp * 0.1);
      ctx.bezierCurveTo(
        sp * 1.55, cy - sp * 0.2,
        sp * 2.25, yTop + sp * 0.1,
        sp * 2.25, cy - sp * 1.05
      );
      ctx.bezierCurveTo(
        sp * 2.25, yTop - sp * 0.05,
        sp * 1.35, yTop + sp * 0.05,
        sp * 1.25, yTop + sp * 0.45
      );
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(sp * 1.05, cy + sp * 0.1);
      ctx.bezierCurveTo(
        sp * 1.55, cy + sp * 0.2,
        sp * 2.25, yBot - sp * 0.1,
        sp * 2.25, cy + sp * 1.05
      );
      ctx.bezierCurveTo(
        sp * 2.25, yBot + sp * 0.05,
        sp * 1.35, yBot - sp * 0.05,
        sp * 1.25, yBot - sp * 0.45
      );
      ctx.stroke();
    });
  };
  const alto = buildCClef(2.0); // Centered on L3
  const tenor = buildCClef(1.0); // Centered on L4

  // 4. Percussion / Neutral Clef (two vertical bars OR hollow rectangle spanning L4..L2)
  const percPad = Math.max(2, Math.round(sp * 0.25));
  const percH = staffHeightPx + percPad * 2;
  const percW = Math.max(8, Math.round(sp * 2.1));
  const percBars = buildTemplateFromCanvas(percW, percH, percPad, (ctx, w) => {
    const topL4 = percPad + sp * 1.0;
    const barH = sp * 2.0;
    const barW = Math.max(1.5, sp * 0.36);
    const gap = Math.max(1.5, sp * 0.42);
    const startX = (w - (barW * 2 + gap)) / 2;
    ctx.fillRect(startX, topL4, barW, barH);
    ctx.fillRect(startX + barW + gap, topL4, barW, barH);
  });

  const percBox = buildTemplateFromCanvas(percW, percH, percPad, (ctx, w) => {
    const topL4 = percPad + sp * 1.0;
    const boxH = sp * 2.0;
    const boxW = Math.max(4, sp * 1.15);
    ctx.lineWidth = Math.max(1.2, sp * 0.22);
    ctx.strokeRect((w - boxW) / 2, topL4, boxW, boxH);
  });

  // 5. Sharp (♯) template: centered at anchorOffsetY = h / 2
  const sharpW = Math.max(6, Math.round(sp * 1.15));
  const sharpH = Math.max(10, Math.round(sp * 2.65));
  const sharp = buildTemplateFromCanvas(sharpW, sharpH, Math.round(sharpH / 2), (ctx, w, h) => {
    const x1 = w * 0.31;
    const x2 = w * 0.69;
    const cy = h * 0.5;
    // Two vertical legs
    ctx.lineWidth = Math.max(1.0, sp * 0.14);
    ctx.beginPath();
    ctx.moveTo(x1, h * 0.14);
    ctx.lineTo(x1, h * 0.92);
    ctx.moveTo(x2, h * 0.08);
    ctx.lineTo(x2, h * 0.86);
    ctx.stroke();

    // Two thicker upward-slanted horizontal crossbars
    ctx.lineWidth = Math.max(1.4, sp * 0.3);
    ctx.beginPath();
    ctx.moveTo(w * 0.12, cy - sp * 0.28);
    ctx.lineTo(w * 0.88, cy - sp * 0.48);
    ctx.moveTo(w * 0.12, cy + sp * 0.48);
    ctx.lineTo(w * 0.88, cy + sp * 0.28);
    ctx.stroke();
  });

  // 6. Flat (♭) template: belly center is near lower-third (anchorOffsetY = ~68% of height)
  const flatW = Math.max(6, Math.round(sp * 1.05));
  const flatH = Math.max(10, Math.round(sp * 2.55));
  const flatCenterY = Math.round(flatH * 0.68);
  const flat = buildTemplateFromCanvas(flatW, flatH, flatCenterY, (ctx, w, h) => {
    const stemX = w * 0.24;
    const cy = flatCenterY;
    // Tall left vertical stem
    ctx.lineWidth = Math.max(1.0, sp * 0.16);
    ctx.beginPath();
    ctx.moveTo(stemX, h * 0.06);
    ctx.lineTo(stemX, cy + sp * 0.52);
    ctx.stroke();

    // Lower teardrop loop centered at cy
    ctx.lineWidth = Math.max(1.3, sp * 0.24);
    ctx.beginPath();
    ctx.moveTo(stemX, cy - sp * 0.34);
    ctx.bezierCurveTo(
      w * 0.92, cy - sp * 0.58,
      w * 0.94, cy + sp * 0.18,
      stemX, cy + sp * 0.52
    );
    ctx.stroke();
  });

  const set: TemplateSet = {
    staffHeightPx,
    sp,
    treble,
    bass,
    alto,
    tenor,
    percBars,
    percBox,
    sharp,
    flat,
  };
  templateCache.set(staffHeightPx, set);
  return set;
}

/**
 * 2D integral image helper for O(1) rectangular sum and sum-of-squares queries.
 */
interface IntegralBuffer {
  width: number;
  height: number;
  ink: Float32Array;
  sum: Float64Array;
  sqSum: Float64Array;
}

function buildIntegralBuffer(ink: Float32Array, width: number, height: number): IntegralBuffer {
  const stride = width + 1;
  const sum = new Float64Array(stride * (height + 1));
  const sqSum = new Float64Array(stride * (height + 1));

  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    let rowSq = 0;
    const srcOff = y * width;
    const dstOff = (y + 1) * stride;
    const prevOff = y * stride;
    for (let x = 0; x < width; x++) {
      const v = ink[srcOff + x];
      rowSum += v;
      rowSq += v * v;
      sum[dstOff + x + 1] = sum[prevOff + x + 1] + rowSum;
      sqSum[dstOff + x + 1] = sqSum[prevOff + x + 1] + rowSq;
    }
  }
  return { width, height, ink, sum, sqSum };
}

function rectSum(buf: Float64Array, stride: number, x: number, y: number, w: number, h: number): number {
  const x2 = x + w;
  const y2 = y + h;
  return (
    buf[y2 * stride + x2] -
    buf[y * stride + x2] -
    buf[y2 * stride + x] +
    buf[y * stride + x]
  );
}

/**
 * Evaluates exact OpenCV TM_CCOEFF_NORMED correlation at top-left position (ox, oy)
 * inside `imgBuf` against `tpl`. Returns score in [-1, 1] (or 0 if patch has negligible ink).
 */
function evalNccAt(imgBuf: IntegralBuffer, tpl: GlyphTemplate, ox: number, oy: number): number {
  const tw = tpl.width;
  const th = tpl.height;
  if (ox < 0 || oy < 0 || ox + tw > imgBuf.width || oy + th > imgBuf.height) return -1;

  const stride = imgBuf.width + 1;
  const n = tw * th;
  const s = rectSum(imgBuf.sum, stride, ox, oy, tw, th);
  // Require meaningful ink energy so white space doesn't produce noisy correlation
  if (s < Math.max(2.0, n * 0.035)) return 0;

  const sq = rectSum(imgBuf.sqSum, stride, ox, oy, tw, th);
  const mean = s / n;
  const variance = sq - s * mean;
  if (variance <= 1e-4) return 0;

  const imgNorm = Math.sqrt(variance);
  const ink = imgBuf.ink;
  const tCent = tpl.centered;
  const iw = imgBuf.width;

  let dot = 0;
  for (let ty = 0; ty < th; ty++) {
    const imgRow = (oy + ty) * iw + ox;
    const tplRow = ty * tw;
    for (let tx = 0; tx < tw; tx++) {
      dot += ink[imgRow + tx] * tCent[tplRow + tx];
    }
  }
  // Because sum(tCent) === 0, dot((I - mean(I)), tCent) === dot(I, tCent)!
  return dot / (imgNorm * tpl.norm);
}

/**
 * Extracts a staff-line-suppressed ink buffer for Measure 1 of a single stave.
 * Horizontal staff-line pixels that lack vertical glyph ink immediately above or below are suppressed.
 */
function extractCleanMeasureOneBuffer(
  imgData: Uint8ClampedArray,
  pageWidth: number,
  pageHeight: number,
  stave: StavePixelBounds,
  scanLeftPx: number,
  scanRightPx: number
): {
  buf: IntegralBuffer;
  cropLeftPx: number;
  cropTopPx: number;
  l5LocalY: number;
  l1LocalY: number;
  sp: number;
} {
  const staffH = Math.max(12, stave.sBotPx - stave.sTopPx);
  const sp = staffH / 4;
  const padTop = Math.round(sp * 1.9);
  const padBot = Math.round(sp * 1.7);

  const cropLeftPx = Math.max(0, Math.floor(scanLeftPx));
  const cropRightPx = Math.min(pageWidth - 1, Math.ceil(scanRightPx));
  const cropTopPx = Math.max(0, Math.floor(stave.sTopPx - padTop));
  const cropBotPx = Math.min(pageHeight - 1, Math.ceil(stave.sBotPx + padBot));

  const w = Math.max(8, cropRightPx - cropLeftPx + 1);
  const h = Math.max(12, cropBotPx - cropTopPx + 1);
  const rawInk = new Float32Array(w * h);

  for (let y = 0; y < h; y++) {
    const py = cropTopPx + y;
    const rowOff = py * pageWidth * 4;
    const dstOff = y * w;
    for (let x = 0; x < w; x++) {
      const px = cropLeftPx + x;
      const idx = rowOff + px * 4;
      const lum = 0.299 * imgData[idx] + 0.587 * imgData[idx + 1] + 0.114 * imgData[idx + 2];
      // Soft contrast boost so slightly anti-aliased glyphs reach crisp 1.0 ink while paper stays 0.0
      rawInk[dstOff + x] = lum >= 226 ? 0 : Math.min(1, (226 - lum) / 145);
    }
  }

  // Mark exact staff-line rows (including 1px anti-aliasing halo)
  const isStaffLineRow = new Uint8Array(h);
  const lineRows =
    stave.staffLineRowsPx.length >= 2
      ? stave.staffLineRowsPx
      : [0, 1, 2, 3, 4].map((i) => Math.round(stave.sTopPx + i * sp));

  for (const ly of lineRows) {
    const localY = ly - cropTopPx;
    for (let dy = -1; dy <= 1; dy++) {
      const ry = localY + dy;
      if (ry >= 0 && ry < h) isStaffLineRow[ry] = 1;
    }
  }

  // Suppress pure horizontal staff lines: remove ink on staff-line rows if there is no glyph ink
  // within +/- lineCheckDist vertically above OR below.
  const cleanInk = new Float32Array(rawInk);
  const checkDist = Math.max(2, Math.min(4, Math.round(sp * 0.34)));

  for (let y = 0; y < h; y++) {
    if (!isStaffLineRow[y]) continue;
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      if (rawInk[rowOff + x] <= 0.01) continue;
      const upY = y - checkDist;
      const dnY = y + checkDist;
      const hasAbove = upY >= 0 && rawInk[upY * w + x] > 0.22;
      const hasBelow = dnY < h && rawInk[dnY * w + x] > 0.22;
      if (!hasAbove && !hasBelow) {
        cleanInk[rowOff + x] = 0;
      }
    }
  }

  return {
    buf: buildIntegralBuffer(cleanInk, w, h),
    cropLeftPx,
    cropTopPx,
    l5LocalY: stave.sTopPx - cropTopPx,
    l1LocalY: stave.sBotPx - cropTopPx,
    sp,
  };
}

/**
 * Computes vertical column ink projections within a specified local Y range [yMin..yMax].
 */
function computeColumnInk(
  ink: Float32Array,
  w: number,
  h: number,
  yMin: number,
  yMax: number
): Float32Array {
  const clampedMin = Math.max(0, Math.floor(yMin));
  const clampedMax = Math.min(h - 1, Math.ceil(yMax));
  const cols = new Float32Array(w);
  for (let y = clampedMin; y <= clampedMax; y++) {
    const off = y * w;
    for (let x = 0; x < w; x++) {
      cols[x] += ink[off + x];
    }
  }
  return cols;
}

/**
 * Finds contiguous horizontal ink blobs (glyph components) across `cols` starting at `startX`.
 */
function findInkBlobs(
  cols: Float32Array,
  startX: number,
  endX: number,
  minColInk: number,
  maxInternalGapPx: number
): { x0: number; x1: number; mass: number }[] {
  const blobs: { x0: number; x1: number; mass: number }[] = [];
  const s = Math.max(0, Math.floor(startX));
  const e = Math.min(cols.length - 1, Math.floor(endX));
  let x = s;

  while (x <= e) {
    while (x <= e && cols[x] < minColInk) x++;
    if (x > e) break;

    const x0 = x;
    let x1 = x;
    let mass = 0;
    let gap = 0;

    while (x <= e) {
      if (cols[x] >= minColInk) {
        x1 = x;
        mass += cols[x];
        gap = 0;
      } else {
        gap++;
        if (gap > maxInternalGapPx) break;
      }
      x++;
    }

    if (mass >= minColInk * 1.5) {
      blobs.push({ x0, x1, mass });
    }
  }
  return blobs;
}

/**
 * Runs exact 5-line stave-bound Clef & Key Signature (+ Time Signature) template matching
 * across the entirety of Measure 1 for every stave on the page, and snaps Divider #0 (M.1 Start)
 * cleanly past the widest detected header across all transposing instruments.
 */
export function detectClefsAndKeySignaturesInMeasureOne(
  imgData: Uint8ClampedArray,
  pageWidth: number,
  pageHeight: number,
  staves: StavePixelBounds[],
  leftSystemBarPx: number,
  firstInteriorBarPx: number
): PageHeaderMatchResult {
  if (staves.length === 0) {
    const fallbackPx = Math.min(pageWidth - 10, leftSystemBarPx + Math.round(pageWidth * 0.065));
    return {
      m1StartPx: fallbackPx,
      m1StartX: Math.round((fallbackPx / Math.max(1, pageWidth)) * 1000),
      widestStaveIndex: null,
      hasEnsembleTimeSignature: false,
      staveHeaders: [],
    };
  }

  // Scan the entirety of Measure 1 (skip 2px past leftSystemBarPx to avoid the barline stroke itself)
  const scanLeftPx = Math.min(pageWidth - 10, Math.max(0, leftSystemBarPx + 2));
  const scanRightPx = Math.max(
    scanLeftPx + 24,
    Math.min(pageWidth - 4, firstInteriorBarPx - 2)
  );

  interface IntermediateStaveResult {
    stave: StavePixelBounds;
    clean: ReturnType<typeof extractCleanMeasureOneBuffer>;
    clef: DetectedClefType;
    clefScore: number;
    clefRightPx: number;
    accidentalType: AccidentalFamily;
    accidentalCount: number;
    keyRightPx: number;
    hasTimeSignature: boolean;
    timeRightPx: number;
    headerEndPx: number;
  }

  const intermediate: IntermediateStaveResult[] = [];

  for (const stave of staves) {
    const staffH = Math.max(12, stave.sBotPx - stave.sTopPx);
    const templates = getTemplatesForStaffHeight(staffH);
    const sp = templates.sp;

    const clean = extractCleanMeasureOneBuffer(
      imgData,
      pageWidth,
      pageHeight,
      stave,
      scanLeftPx,
      scanRightPx
    );

    const { buf, cropLeftPx, l5LocalY, l1LocalY } = clean;
    const colInkFull = computeColumnInk(
      buf.ink,
      buf.width,
      buf.height,
      l5LocalY - sp * 1.4,
      l1LocalY + sp * 1.3
    );

    // Find the first meaningful glyph ink inside Measure 1 (skipping any 1-2px residual barline edge)
    const minInkCol = Math.max(0.75, sp * 0.22);
    let firstInkLocalX = 0;
    for (let lx = 1; lx < buf.width - 4; lx++) {
      if (colInkFull[lx] >= minInkCol) {
        // Verify it's not a stray 1px speck
        if (colInkFull[lx + 1] >= minInkCol * 0.6 || colInkFull[lx] >= minInkCol * 1.8) {
          firstInkLocalX = lx;
          break;
        }
      }
    }

    // -----------------------------------------------------------------------
    // STEP 1: Clef Template Matching (TM_CCOEFF_NORMED across Measure 1 start)
    // -----------------------------------------------------------------------
    // Search from firstInkLocalX - 2 across a generous window inside Measure 1 so indented clefs are found
    const clefSearchStart = Math.max(0, firstInkLocalX - 2);
    const clefSearchEnd = Math.min(
      buf.width - 1,
      Math.max(firstInkLocalX + Math.round(sp * 3.8), Math.round(buf.width * 0.45))
    );

    const clefCandidates: {
      type: DetectedClefType;
      tpl: GlyphTemplate;
    }[] = [
      { type: 'treble', tpl: templates.treble },
      { type: 'bass', tpl: templates.bass },
      { type: 'alto', tpl: templates.alto },
      { type: 'tenor', tpl: templates.tenor },
      { type: 'percussion', tpl: templates.percBars },
      { type: 'percussion', tpl: templates.percBox },
    ];

    let bestClef: DetectedClefType = 'unknown';
    let bestClefScore = -1;
    let bestClefX = clefSearchStart;
    let bestClefTpl: GlyphTemplate = templates.treble;

    for (const cand of clefCandidates) {
      const tpl = cand.tpl;
      const baseOy = Math.round(l5LocalY - tpl.anchorOffsetY);
      const maxOx = Math.min(buf.width - tpl.width, clefSearchEnd - Math.floor(tpl.width * 0.5));

      let localBestScore = -1;
      let localBestOx = clefSearchStart;

      // Scan around the expected staff-locked vertical anchor (+/- 2px)
      for (let ox = clefSearchStart; ox <= maxOx; ox++) {
        for (let dy = -2; dy <= 2; dy++) {
          const oy = baseOy + dy;
          const score = evalNccAt(buf, tpl, ox, oy);
          if (score > localBestScore) {
            localBestScore = score;
            localBestOx = ox;
          }
        }
      }

      // Engraving structural tie-breakers (purely from the matched patch's ink geometry relative to L5..L1)
      let adjustedScore = localBestScore;
      if (localBestScore > 0.12) {
        const patchX0 = Math.max(0, localBestOx);
        const patchX1 = Math.min(buf.width - 1, localBestOx + tpl.width - 1);
        const aboveL5Ink = rectSum(
          buf.sum,
          buf.width + 1,
          patchX0,
          Math.max(0, Math.round(l5LocalY - sp * 1.45)),
          Math.max(1, patchX1 - patchX0),
          Math.max(1, Math.round(sp * 1.25))
        );
        const belowL1Ink = rectSum(
          buf.sum,
          buf.width + 1,
          patchX0,
          Math.min(buf.height - 2, Math.round(l1LocalY + sp * 0.2)),
          Math.max(1, patchX1 - patchX0),
          Math.max(1, Math.min(buf.height - Math.round(l1LocalY + sp * 0.2) - 1, Math.round(sp * 1.15)))
        );
        const insideStaffInk = rectSum(
          buf.sum,
          buf.width + 1,
          patchX0,
          Math.max(0, Math.round(l5LocalY)),
          Math.max(1, patchX1 - patchX0),
          Math.max(1, Math.round(staffH))
        );

        const outsideRatio = (aboveL5Ink + belowL1Ink) / Math.max(1, insideStaffInk);
        if (cand.type === 'treble') {
          // Treble clef uniquely projects strong ink both above L5 and below L1
          if (aboveL5Ink > sp * 1.2 && belowL1Ink > sp * 0.8) adjustedScore += 0.12;
          else if (outsideRatio < 0.08) adjustedScore -= 0.14;
        } else if (cand.type === 'bass') {
          // Bass clef sits tightly within L5..L1 (almost zero ink above L5 or below L1)
          if (outsideRatio < 0.12) adjustedScore += 0.06;
          else if (outsideRatio > 0.35) adjustedScore -= 0.12;
        } else if (cand.type === 'percussion') {
          // Percussion clef sits strictly inside L4..L2 (no ink above L5, no ink below L1, low ink in S4/S1)
          if (outsideRatio < 0.06) adjustedScore += 0.05;
          else adjustedScore -= 0.15;
        } else if (cand.type === 'alto' || cand.type === 'tenor') {
          if (cand.type === 'alto' && outsideRatio < 0.15) adjustedScore += 0.03;
          if (cand.type === 'tenor' && aboveL5Ink > sp * 0.7 && belowL1Ink < sp * 0.5) {
            adjustedScore += 0.05;
          }
        }
      }

      if (adjustedScore > bestClefScore) {
        bestClefScore = adjustedScore;
        bestClef = cand.type;
        bestClefX = localBestOx;
        bestClefTpl = tpl;
      }
    }

    // Refine exact clefRightLocalX by walking to the end of the clef's contiguous ink footprint
    // (For Bass clef, also include its twin colon dots up to ~0.75*sp past the curve!)
    let clefRightLocalX = Math.min(
      buf.width - 2,
      bestClefX + Math.round(bestClefTpl.width * 0.92)
    );
    if (bestClefScore >= 0.18) {
      const scanEnd = Math.min(buf.width - 2, bestClefX + Math.round(bestClefTpl.width * 1.25));
      // Walk backwards or forwards to snap tightly to the actual ink right edge of the clef
      let lastInkX = bestClefX + Math.round(bestClefTpl.width * 0.65);
      let consecutiveEmpty = 0;
      const maxGapInsideClef = bestClef === 'bass' ? Math.max(3, Math.round(sp * 0.65)) : Math.max(2, Math.round(sp * 0.25));

      for (let lx = Math.max(0, bestClefX); lx <= scanEnd; lx++) {
        if (colInkFull[lx] >= minInkCol * 0.65) {
          lastInkX = lx;
          consecutiveEmpty = 0;
        } else {
          consecutiveEmpty++;
          if (lx > bestClefX + Math.round(bestClefTpl.width * 0.55) && consecutiveEmpty > maxGapInsideClef) {
            break;
          }
        }
      }
      clefRightLocalX = Math.min(buf.width - 2, lastInkX + 1);
    } else {
      // Fallback if page has an unusual clef or empty staff
      bestClef = 'unknown';
      clefRightLocalX = Math.min(buf.width - 2, firstInkLocalX + Math.round(sp * 2.2));
    }

    // -----------------------------------------------------------------------
    // STEP 2: Key Signature Accidental Scanning (Right of Clef across Measure 1)
    // -----------------------------------------------------------------------
    let accidentalType: AccidentalFamily = 'none';
    let accidentalCount = 0;
    let keyRightLocalX = clefRightLocalX;

    if (bestClef !== 'percussion') {
      const clefForKey: Exclude<DetectedClefType, 'percussion' | 'unknown'> =
        bestClef === 'unknown' ? 'treble' : bestClef;
      const sharpSteps = CANONICAL_SHARP_STEPS[clefForKey];
      const flatSteps = CANONICAL_FLAT_STEPS[clefForKey];

      // Extract horizontal ink blobs strictly inside [L5 - 1.1*sp .. L1 + 0.9*sp] after the clef
      const colInkKeyBand = computeColumnInk(
        buf.ink,
        buf.width,
        buf.height,
        l5LocalY - sp * 1.1,
        l1LocalY + sp * 0.9
      );

      // Key signature accidentals are compact glyphs (~0.55..1.45*sp wide) closely spaced after the clef
      const postClefBlobs = findInkBlobs(
        colInkKeyBand,
        clefRightLocalX + 1,
        buf.width - 2,
        Math.max(0.55, sp * 0.16),
        Math.max(1, Math.round(sp * 0.14))
      );

      // Step through blobs sequentially to verify canonical key signature order & spacing
      let prevRightX = clefRightLocalX;
      let lockedFamily: AccidentalFamily = 'none';

      // Helper to test if a blob (or sub-slice of a touching blob) matches sharp/flat at canonical step `k`
      const evalAccidentalAtStep = (
        centerX: number,
        family: 'sharp' | 'flat',
        k: number
      ): { score: number; bestOx: number; tplW: number } => {
        const tpl = family === 'sharp' ? templates.sharp : templates.flat;
        const step = family === 'sharp' ? sharpSteps[k] : flatSteps[k];
        // step=0 is L1, step=8 is L5 => local Y = l1LocalY - step * (sp / 2)
        const targetCenterY = l1LocalY - step * (sp * 0.5);
        const baseOy = Math.round(targetCenterY - tpl.anchorOffsetY);
        const baseOx = Math.round(centerX - tpl.width / 2);

        let best = -1;
        let bestOx = baseOx;
        const dxRange = Math.max(2, Math.round(sp * 0.25));
        const dyRange = Math.max(2, Math.round(sp * 0.3));

        for (let dx = -dxRange; dx <= dxRange; dx++) {
          const ox = baseOx + dx;
          for (let dy = -dyRange; dy <= dyRange; dy++) {
            const oy = baseOy + dy;
            const sc = evalNccAt(buf, tpl, ox, oy);
            if (sc > best) {
              best = sc;
              bestOx = ox;
            }
          }
        }
        return { score: best, bestOx, tplW: tpl.width };
      };

      // Check vertical ink span of a horizontal slice [x0..x1] to reject tall full-staff time signatures or stems
      const getVerticalInkExtentSp = (x0: number, x1: number): { topLocalY: number; botLocalY: number; spanSp: number } => {
        let topY = buf.height;
        let botY = -1;
        const cx0 = Math.max(0, x0);
        const cx1 = Math.min(buf.width - 1, x1);
        for (let y = 0; y < buf.height; y++) {
          const off = y * buf.width;
          for (let x = cx0; x <= cx1; x++) {
            if (buf.ink[off + x] > 0.28) {
              if (y < topY) topY = y;
              if (y > botY) botY = y;
              break;
            }
          }
        }
        if (botY < topY) return { topLocalY: 0, botLocalY: 0, spanSp: 0 };
        return { topLocalY: topY, botLocalY: botY, spanSp: (botY - topY) / sp };
      };

      // Flatten wide touching accidental clusters (some fonts print 2-3 sharps/flats touching by 1px!)
      const candidateCenters: { x0: number; x1: number; cx: number }[] = [];
      for (const blob of postClefBlobs) {
        const bw = blob.x1 - blob.x0 + 1;
        const gapFromPrev = blob.x0 - (candidateCenters.length > 0 ? candidateCenters[candidateCenters.length - 1].x1 : prevRightX);
        // Stop collecting candidates once a large musical gap appears (e.g. gap into Beat 1 notes/rests)
        const maxAllowedGap = candidateCenters.length === 0 ? sp * 2.15 : sp * 1.35;
        if (gapFromPrev > maxAllowedGap) break;

        if (bw <= sp * 1.65) {
          candidateCenters.push({ x0: blob.x0, x1: blob.x1, cx: (blob.x0 + blob.x1) / 2 });
        } else if (bw <= sp * 6.8) {
          // Potentially touching accidentals: subdivide into ~1.05*sp nominal accidental slots
          const estCount = Math.min(7 - candidateCenters.length, Math.max(2, Math.round(bw / (sp * 1.02))));
          const slotW = bw / estCount;
          for (let i = 0; i < estCount; i++) {
            const sx0 = Math.round(blob.x0 + i * slotW);
            const sx1 = Math.round(blob.x0 + (i + 1) * slotW - 1);
            candidateCenters.push({ x0: sx0, x1: sx1, cx: (sx0 + sx1) / 2 });
          }
        } else {
          // Very wide connected cluster (e.g., beamed eighth notes) -> end of key signature
          break;
        }
        if (candidateCenters.length >= 7) break;
      }

      const accThresholdFirst = 0.34;
      const accThresholdNext = 0.29;

      for (let k = 0; k < Math.min(7, candidateCenters.length); k++) {
        const slot = candidateCenters[k];
        const gapFromPrev = slot.x0 - prevRightX;
        const maxGap = k === 0 ? sp * 2.15 : sp * 1.28;
        if (gapFromPrev > maxGap) break;

        // Guard against full-height time signature digits (span >= 3.55*sp strictly across L5..L1) or huge note stems
        const ext = getVerticalInkExtentSp(slot.x0, slot.x1);
        if (ext.spanSp < 1.1 || ext.spanSp > 3.55) break;

        if (lockedFamily === 'none') {
          const sharpRes = evalAccidentalAtStep(slot.cx, 'sharp', 0);
          const flatRes = evalAccidentalAtStep(slot.cx, 'flat', 0);

          if (sharpRes.score >= flatRes.score && sharpRes.score >= accThresholdFirst) {
            lockedFamily = 'sharp';
            accidentalType = 'sharp';
            accidentalCount = 1;
            prevRightX = Math.max(slot.x1, sharpRes.bestOx + sharpRes.tplW);
            keyRightLocalX = prevRightX;
          } else if (flatRes.score > sharpRes.score && flatRes.score >= accThresholdFirst) {
            lockedFamily = 'flat';
            accidentalType = 'flat';
            accidentalCount = 1;
            prevRightX = Math.max(slot.x1, flatRes.bestOx + flatRes.tplW);
            keyRightLocalX = prevRightX;
          } else {
            // First glyph right after clef is NOT a sharp or flat (likely Time Signature or Beat 1 note!)
            break;
          }
        } else {
          const res = evalAccidentalAtStep(slot.cx, lockedFamily, k);
          if (res.score >= accThresholdNext) {
            accidentalCount = k + 1;
            prevRightX = Math.max(slot.x1, res.bestOx + res.tplW);
            keyRightLocalX = prevRightX;
          } else {
            break;
          }
        }
      }
    }

    const clefRightPx = cropLeftPx + clefRightLocalX;
    const keyRightPx = cropLeftPx + keyRightLocalX;

    intermediate.push({
      stave,
      clean,
      clef: bestClef,
      clefScore: Math.max(0, Math.min(1, Number(bestClefScore.toFixed(2)))),
      clefRightPx,
      accidentalType,
      accidentalCount,
      keyRightPx,
      hasTimeSignature: false,
      timeRightPx: keyRightPx,
      headerEndPx: keyRightPx,
    });
  }

  // -------------------------------------------------------------------------
  // STEP 3: Ensemble Time Signature Detection (Immediately Right of Key Sig.)
  // -------------------------------------------------------------------------
  // On conductor score page 1 (or meter changes), a Time Signature sits at a shared X column
  // across >= 55% of staves, strictly inside [L5..L1], right after the widest key signature.
  const validKeyRights = intermediate
    .map((item) => item.keyRightPx)
    .sort((a, b) => a - b);
  const medianSp = (() => {
    const sps = intermediate.map((it) => it.clean.sp).sort((a, b) => a - b);
    return sps[Math.floor(sps.length / 2)] || 4;
  })();

  // Use the 90th-percentile / widest non-outlier keyRightPx as the starting reference for Time Sig
  const maxKeyRightPx = validKeyRights[validKeyRights.length - 1] ?? scanLeftPx + Math.round(medianSp * 2.5);

  // Look for a shared Time Signature glyph column in [maxKeyRightPx + 1 .. maxKeyRightPx + 4.8 * medianSp]
  const timeScanStartPx = Math.min(scanRightPx - 6, maxKeyRightPx + 1);
  const timeScanEndPx = Math.min(
    scanRightPx - Math.round(medianSp * 1.4),
    maxKeyRightPx + Math.round(medianSp * 4.8)
  );

  let hasEnsembleTimeSignature = false;
  let ensembleTimeRightPx = maxKeyRightPx;

  if (timeScanEndPx > timeScanStartPx + 4) {
    let stavesWithTimeGlyph = 0;
    const detectedTimeEnds: number[] = [];

    for (const item of intermediate) {
      const { buf, cropLeftPx, l5LocalY, l1LocalY, sp } = item.clean;
      const localStart = Math.max(item.keyRightPx - cropLeftPx + 1, timeScanStartPx - cropLeftPx - Math.round(sp * 0.5));
      const localEnd = Math.min(buf.width - 2, timeScanEndPx - cropLeftPx);
      if (localEnd <= localStart + 3) continue;

      const colStaffOnly = computeColumnInk(buf.ink, buf.width, buf.height, l5LocalY - 1, l1LocalY + 1);
      const blobs = findInkBlobs(
        colStaffOnly,
        localStart,
        localEnd,
        Math.max(0.8, sp * 0.24),
        Math.max(1, Math.round(sp * 0.25))
      );

      if (blobs.length > 0) {
        const firstBlob = blobs[0];
        const bw = firstBlob.x1 - firstBlob.x0 + 1;
        // A time signature (e.g. 4/4, 3/4, 6/8, 12/8, C) has width ~0.7..2.7*sp and ink in BOTH upper and lower staff halves
        if (bw >= sp * 0.6 && bw <= sp * 2.8) {
          const midY = Math.round((l5LocalY + l1LocalY) / 2);
          const upperHalfInk = rectSum(
            buf.sum,
            buf.width + 1,
            firstBlob.x0,
            Math.max(0, Math.round(l5LocalY)),
            bw,
            Math.max(1, midY - Math.round(l5LocalY))
          );
          const lowerHalfInk = rectSum(
            buf.sum,
            buf.width + 1,
            firstBlob.x0,
            midY,
            bw,
            Math.max(1, Math.round(l1LocalY) - midY)
          );
          const aboveInk = rectSum(
            buf.sum,
            buf.width + 1,
            firstBlob.x0,
            Math.max(0, Math.round(l5LocalY - sp * 1.1)),
            bw,
            Math.max(1, Math.round(sp * 0.85))
          );
          const belowInk = rectSum(
            buf.sum,
            buf.width + 1,
            firstBlob.x0,
            Math.min(buf.height - 2, Math.round(l1LocalY + sp * 0.25)),
            bw,
            Math.max(1, Math.min(buf.height - Math.round(l1LocalY + sp * 0.25) - 1, Math.round(sp * 0.85)))
          );
          const insideTotal = upperHalfInk + lowerHalfInk;
          // Time signatures sit cleanly inside L5..L1 with balanced top/bottom digits (or C symbol across middle)
          const isCleanInside = (aboveInk + belowInk) <= insideTotal * 0.22;
          const hasBothHalves = upperHalfInk > sp * 0.5 && lowerHalfInk > sp * 0.5;

          if (isCleanInside && hasBothHalves) {
            stavesWithTimeGlyph++;
            detectedTimeEnds.push(cropLeftPx + firstBlob.x1 + 1);
            item.hasTimeSignature = true;
            item.timeRightPx = cropLeftPx + firstBlob.x1 + 1;
          }
        }
      }
    }

    // Confirm ensemble Time Signature only if >= 55% of staves agree at a tightly aligned X column
    const consensusRatio = stavesWithTimeGlyph / intermediate.length;
    if (consensusRatio >= 0.55 && detectedTimeEnds.length >= 1) {
      detectedTimeEnds.sort((a, b) => a - b);
      const q75End = detectedTimeEnds[Math.floor((detectedTimeEnds.length - 1) * 0.85)];
      const q25End = detectedTimeEnds[Math.floor((detectedTimeEnds.length - 1) * 0.2)];
      // Verify tight vertical alignment across staves (all time signatures line up within ~2.0*sp!)
      if (q75End - q25End <= Math.max(8, medianSp * 2.2)) {
        hasEnsembleTimeSignature = true;
        ensembleTimeRightPx = detectedTimeEnds[detectedTimeEnds.length - 1];
      }
    }
  }

  // Finalize per-stave headerEndPx
  for (const item of intermediate) {
    if (hasEnsembleTimeSignature && item.hasTimeSignature) {
      item.headerEndPx = Math.max(item.keyRightPx, item.timeRightPx);
    } else {
      item.hasTimeSignature = false;
      item.headerEndPx = item.keyRightPx;
    }
  }

  // -------------------------------------------------------------------------
  // STEP 4: Snap Page-Wide Divider #0 (M.1 Start) Past the Widest Header
  // -------------------------------------------------------------------------
  // Identify the stave with the widest Clef + Key (+ Time) header across the ensemble
  let widestStaveIdx: number | null = null;
  let widestHeaderPx = scanLeftPx + Math.round(medianSp * 2.0);
  const maxSaneHeaderPx = Math.min(
    scanRightPx - Math.max(10, Math.round(medianSp * 1.4)),
    leftSystemBarPx + Math.max(Math.round(medianSp * 14), Math.round(pageWidth * 0.22))
  );

  for (const item of intermediate) {
    const candidateEnd = Math.min(maxSaneHeaderPx, item.headerEndPx);
    if (candidateEnd > widestHeaderPx) {
      widestHeaderPx = candidateEnd;
      widestStaveIdx = item.stave.staveIndex;
    }
  }
  if (hasEnsembleTimeSignature && ensembleTimeRightPx > widestHeaderPx && ensembleTimeRightPx <= maxSaneHeaderPx) {
    widestHeaderPx = ensembleTimeRightPx;
  }

  // Refine M.1 Start into the cleanest whitespace valley immediately to the right of `widestHeaderPx`
  // (within +1px .. +1.6*medianSp) so the amber divider line never clips the rightmost accidental or time digit!
  const valleySearchStart = Math.min(scanRightPx - 6, Math.round(widestHeaderPx + 2));
  const valleySearchEnd = Math.min(
    scanRightPx - Math.max(6, Math.round(medianSp * 0.9)),
    Math.round(widestHeaderPx + Math.max(6, medianSp * 1.85))
  );

  let m1StartPx = Math.min(scanRightPx - 6, Math.round(widestHeaderPx + Math.max(3, medianSp * 0.45)));

  if (valleySearchEnd > valleySearchStart + 1) {
    let bestValleyPx = valleySearchStart;
    let bestInkLoad = Infinity;

    for (let px = valleySearchStart; px <= valleySearchEnd; px++) {
      let totalInkAcrossStaves = 0;
      for (const item of intermediate) {
        const lx = px - item.clean.cropLeftPx;
        if (lx < 0 || lx >= item.clean.buf.width) continue;
        const { ink, width: bw, height: bh } = item.clean.buf;
        const y0 = Math.max(0, Math.round(item.clean.l5LocalY - item.clean.sp * 0.7));
        const y1 = Math.min(bh - 1, Math.round(item.clean.l1LocalY + item.clean.sp * 0.7));
        for (let y = y0; y <= y1; y++) {
          totalInkAcrossStaves += ink[y * bw + lx];
        }
      }
      // Small preference for staying close to the header end once completely clear of ink
      const distBias = (px - valleySearchStart) * 0.04;
      const cost = totalInkAcrossStaves + distBias;
      if (cost < bestInkLoad) {
        bestInkLoad = cost;
        bestValleyPx = px;
      }
      if (totalInkAcrossStaves < 0.35 && px >= valleySearchStart + Math.max(2, Math.round(medianSp * 0.35))) {
        bestValleyPx = px;
        break;
      }
    }
    m1StartPx = bestValleyPx;
  }

  // Final strict clamp inside Measure 1
  const minAllowedPx = leftSystemBarPx + Math.max(8, Math.round(medianSp * 1.4));
  const maxAllowedPx = Math.max(minAllowedPx + 4, firstInteriorBarPx - Math.max(8, Math.round(medianSp * 0.9)));
  m1StartPx = Math.max(minAllowedPx, Math.min(maxAllowedPx, m1StartPx));

  const toNormX = (px: number) => Math.max(0, Math.min(1000, Math.round((px / Math.max(1, pageWidth)) * 1000)));
  const toNormY = (py: number) => Math.max(0, Math.min(1000, Math.round((py / Math.max(1, pageHeight)) * 1000)));

  const staveHeaders: StaveHeaderDetection[] = intermediate.map((item) => {
    const headerEndX = toNormX(item.headerEndPx);
    return {
      staveIndex: item.stave.staveIndex,
      exactLinesYNorm: [toNormY(item.stave.sTopPx), toNormY(item.stave.sBotPx)],
      clef: item.clef,
      clefScore: item.clefScore,
      clefRightX: toNormX(item.clefRightPx),
      accidentalType: item.accidentalType,
      accidentalCount: item.accidentalCount,
      keyLabel: formatKeySignatureLabel(item.clef, item.accidentalType, item.accidentalCount),
      keyRightX: toNormX(item.keyRightPx),
      hasTimeSignature: item.hasTimeSignature,
      headerEndX,
      isWidestHeader: item.stave.staveIndex === widestStaveIdx,
    };
  });

  return {
    m1StartPx,
    m1StartX: toNormX(m1StartPx),
    widestStaveIndex: widestStaveIdx,
    hasEnsembleTimeSignature,
    staveHeaders,
  };
}
