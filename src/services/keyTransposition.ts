/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Circle-of-Fifths Key Signature Transposition Utility.
 * Reads a single Concert Pitch key signature (e.g. Concert E minor / G major = +1 sharp)
 * and mathematically derives every transposing instrument's written key signature.
 */

import type {
  AccidentalFamily,
  DetectedClefType,
  StaveHeaderDetection,
} from './clefKeyMatcher';

export interface ConcertKeyOption {
  fifths: number; // -7..+7
  label: string;
  majorName: string;
  minorName: string;
}

export const CONCERT_KEY_OPTIONS: ConcertKeyOption[] = [
  { fifths: 0, label: '0 · C / Am', majorName: 'C major', minorName: 'A minor' },
  { fifths: 1, label: '1♯ · G / Em', majorName: 'G major', minorName: 'E minor' },
  { fifths: 2, label: '2♯ · D / Bm', majorName: 'D major', minorName: 'B minor' },
  { fifths: 3, label: '3♯ · A / F♯m', majorName: 'A major', minorName: 'F♯ minor' },
  { fifths: 4, label: '4♯ · E / C♯m', majorName: 'E major', minorName: 'C♯ minor' },
  { fifths: 5, label: '5♯ · B / G♯m', majorName: 'B major', minorName: 'G♯ minor' },
  { fifths: 6, label: '6♯ · F♯ / D♯m', majorName: 'F♯ major', minorName: 'D♯ minor' },
  { fifths: 7, label: '7♯ · C♯ / A♯m', majorName: 'C♯ major', minorName: 'A♯ minor' },
  { fifths: -1, label: '1♭ · F / Dm', majorName: 'F major', minorName: 'D minor' },
  { fifths: -2, label: '2♭ · B♭ / Gm', majorName: 'B♭ major', minorName: 'G minor' },
  { fifths: -3, label: '3♭ · E♭ / Cm', majorName: 'E♭ major', minorName: 'C minor' },
  { fifths: -4, label: '4♭ · A♭ / Fm', majorName: 'A♭ major', minorName: 'F minor' },
  { fifths: -5, label: '5♭ · D♭ / B♭m', majorName: 'D♭ major', minorName: 'B♭ minor' },
  { fifths: -6, label: '6♭ · G♭ / E♭m', majorName: 'G♭ major', minorName: 'E♭ minor' },
  { fifths: -7, label: '7♭ · C♭ / A♭m', majorName: 'C♭ major', minorName: 'A♭ minor' },
];

const FIFTHS_TO_LABEL = new Map<number, string>(
  CONCERT_KEY_OPTIONS.map((o) => [o.fifths, o.label])
);

export function formatFifthsLabel(fifths: number): string {
  const clamped = Math.max(-7, Math.min(7, Math.round(fifths)));
  return FIFTHS_TO_LABEL.get(clamped) || '0 · C / Am';
}

export function normalizeFifths(fifths: number): number {
  let f = Math.round(fifths);
  while (f > 7) f -= 12;
  while (f < -7) f += 12;
  return f;
}

/**
 * Parses a key signature text (e.g. "Concert E minor", "G major", "Eb Major", "3 flats", "1♯ · G/Em")
 * into a signed Circle-of-Fifths integer (-7..+7), or null if unrecognized.
 */
export function parseConcertKeyToFifths(rawKeyText?: string | null): number | null {
  if (!rawKeyText) return null;
  const text = rawKeyText
    .trim()
    .replace(/♯/g, '#')
    .replace(/♭/g, 'b')
    .replace(/\s+/g, ' ');
  if (!text) return null;

  // 1. Explicit sharp/flat counts: "3#", "3b", "3 sharps", "2 flats"
  const countMatch = text.match(/(\d)\s*(#|sharp|sharps|b|flat|flats)\b/i);
  if (countMatch) {
    const num = Math.min(7, Math.max(0, parseInt(countMatch[1], 10)));
    const kind = countMatch[2].toLowerCase();
    if (kind === '#' || kind.startsWith('sharp')) return num;
    if (kind === 'b' || kind.startsWith('flat')) return -num;
  }

  const lower = text.toLowerCase();

  // Check minor keys first so "E minor" doesn't get misread as "E major"
  const minorMap: [RegExp, number][] = [
    [/\ba#\s*(min|minor|m\b)/, 7],
    [/\bd#\s*(min|minor|m\b)/, 6],
    [/\bg#\s*(min|minor|m\b)/, 5],
    [/\bc#\s*(min|minor|m\b)/, 4],
    [/\bf#\s*(min|minor|m\b)/, 3],
    [/\bab\s*(min|minor|m\b)/, -7],
    [/\beb\s*(min|minor|m\b)/, -6],
    [/\bbb\s*(min|minor|m\b)/, -5],
    [/\bf\s*(min|minor|m\b)/, -4],
    [/\bc\s*(min|minor|m\b)/, -3],
    [/\bg\s*(min|minor|m\b)/, -2],
    [/\bd\s*(min|minor|m\b)/, -1],
    [/\ba\s*(min|minor|m\b)/, 0],
    [/\be\s*(min|minor|m\b)/, 1],
    [/\bb\s*(min|minor|m\b)/, 2],
  ];
  for (const [rx, val] of minorMap) {
    if (rx.test(lower)) return val;
  }

  // Check major keys
  const majorMap: [RegExp, number][] = [
    [/\bc#\s*(maj|major)?\b/, 7],
    [/\bf#\s*(maj|major)?\b/, 6],
    [/\bcb\s*(maj|major)?\b/, -7],
    [/\bgb\s*(maj|major)?\b/, -6],
    [/\bdb\s*(maj|major)?\b/, -5],
    [/\bab\s*(maj|major)?\b/, -4],
    [/\beb\s*(maj|major)?\b/, -3],
    [/\bbb\s*(maj|major)?\b/, -2],
    [/\bb\s*(maj|major)\b/, 5],
    [/\be\s*(maj|major)\b/, 4],
    [/\ba\s*(maj|major)\b/, 3],
    [/\bd\s*(maj|major)\b/, 2],
    [/\bg\s*(maj|major)\b/, 1],
    [/\bf\s*(maj|major)\b/, -1],
    [/\bc\s*(maj|major)\b/, 0],
  ];
  for (const [rx, val] of majorMap) {
    if (rx.test(lower)) return val;
  }

  if (/\b0\b/.test(lower) || lower.includes('no sharp') || lower.includes('open')) {
    return 0;
  }
  return null;
}

const PITCHED_PERCUSSION_RX =
  /\b(timpani|timp\.?|marimba|xylophone|xylo\.?|vibraphone|vib\.?|glockenspiel|glock\.?|bells|chimes|tubular|celesta|crotales)\b/i;

const UNPITCHED_PERCUSSION_RX =
  /\b(snare|bass drum|b\.?\s*d\.?|cymbal|crash|suspended|triangle|tambourine|drum\s*set|drums|hi-?hat|tom|conga|bongo|wood\s*block|temple\s*block|shaker|claves|castanet|tam-?tam|gong|percussion|perc\.?)\b/i;

export interface InstrumentTranspositionInfo {
  fifthsOffset: number; // Written fifths = concertFifths + fifthsOffset
  isUnpitched: boolean;
  isConcertPitch: boolean;
  shortTag: string; // e.g. "Concert", "In B♭ (+2)", "In E♭ (+3)", "In F (+1)", "Unpitched"
  canonicalLabel: string; // e.g. "Concert Pitch", "In B♭", "In B♭ (8vb)", "In E♭", "In E♭ (8vb)"
  /** MusicXML <transpose> values (written -> sounding pitch) */
  diatonic: number;
  chromatic: number;
  octaveChange: number;
}

export const TRANSPOSITION_OPTIONS: string[] = [
  'Concert Pitch',
  'In C',
  'In C (8va)',
  'In C (8vb)',
  'In B♭',
  'In B♭ (8vb)',
  'In E♭',
  'In E♭ (8vb)',
  'In E♭ (High)',
  'In F',
  'In A',
  'In G',
  'In D',
  'Unpitched',
];

const DIATONIC_STEPS = ['C', 'D', 'E', 'F', 'G', 'A', 'B'] as const;
const STEP_SEMITONES = [0, 2, 4, 5, 7, 9, 11] as const;

/**
 * Exact diatonic + chromatic transposition from written pitch to concert (sounding) pitch
 * using MusicXML <transpose> intervals (written -> sounding).
 * Example: Alto Sax (diatonic -5, chromatic -9, octaveChange 0) written C5 -> Concert E♭4.
 */
export function transposeWrittenPitchToConcert(
  step: string,
  alter: number,
  octave: number,
  diatonic: number,
  chromatic: number,
  octaveChange: number = 0
): { step: string; alter: number; octave: number } {
  const stepIdx = DIATONIC_STEPS.indexOf(step.toUpperCase() as (typeof DIATONIC_STEPS)[number]);
  if (stepIdx < 0 || !Number.isFinite(octave)) {
    return { step, alter, octave };
  }
  if (diatonic === 0 && chromatic === 0 && octaveChange === 0) {
    return { step: DIATONIC_STEPS[stepIdx], alter, octave };
  }

  const writtenDiatonic = octave * 7 + stepIdx;
  const writtenMidi = (octave + 1) * 12 + STEP_SEMITONES[stepIdx] + alter;

  const concertDiatonic = writtenDiatonic + diatonic + octaveChange * 7;
  const concertMidi = writtenMidi + chromatic + octaveChange * 12;

  const concertOctave = Math.floor(concertDiatonic / 7);
  const concertStepIdx = ((concertDiatonic % 7) + 7) % 7;
  const concertStep = DIATONIC_STEPS[concertStepIdx];
  const naturalMidi = (concertOctave + 1) * 12 + STEP_SEMITONES[concertStepIdx];
  const concertAlter = concertMidi - naturalMidi;

  // Guard against triple-accidentals on extreme enharmonic spellings
  if (Math.abs(concertAlter) <= 2) {
    return { step: concertStep, alter: concertAlter, octave: concertOctave };
  }

  const pc = ((concertMidi % 12) + 12) % 12;
  const fallbackOctave = Math.floor(concertMidi / 12) - 1;
  const useFlats = chromatic < 0 || alter < 0;
  const flatSpellings: [string, number][] = [
    ['C', 0],
    ['D', -1],
    ['D', 0],
    ['E', -1],
    ['E', 0],
    ['F', 0],
    ['G', -1],
    ['G', 0],
    ['A', -1],
    ['A', 0],
    ['B', -1],
    ['B', 0],
  ];
  const sharpSpellings: [string, number][] = [
    ['C', 0],
    ['C', 1],
    ['D', 0],
    ['D', 1],
    ['E', 0],
    ['F', 0],
    ['F', 1],
    ['G', 0],
    ['G', 1],
    ['A', 0],
    ['A', 1],
    ['B', 0],
  ];
  const [fbStep, fbAlter] = (useFlats ? flatSpellings : sharpSpellings)[pc];
  return { step: fbStep, alter: fbAlter, octave: fallbackOctave };
}

/**
 * Returns the Circle-of-Fifths delta from written key to concert key for a given
 * MusicXML <transpose> (<diatonic>, <chromatic>).
 * Example: Alto Sax (diatonic -5, chromatic -9) -> -3 (Written A major +3 -> Concert C major 0).
 */
export function transposeDeltaFifths(diatonic: number, chromatic: number): number {
  if (chromatic === 0 && diatonic === 0) return 0;
  const targetSemi = ((chromatic % 12) + 12) % 12;
  const targetDiat = ((diatonic % 7) + 7) % 7;
  for (let f = -6; f <= 6; f++) {
    const semi = (((7 * f) % 12) + 12) % 12;
    const diat = (((4 * f) % 7) + 7) % 7;
    if (semi === targetSemi && diat === targetDiat) {
      return f;
    }
  }
  // Fallback from chromatic semitones alone if <diatonic> was omitted
  const chromToFifths: Record<number, number> = {
    0: 0,
    7: 1,
    2: 2,
    9: 3,
    4: 4,
    11: 5,
    6: 6,
    5: -1,
    10: -2,
    3: -3,
    8: -4,
    1: -5,
  };
  return chromToFifths[targetSemi] ?? 0;
}

/**
 * Formats MusicXML <transpose> values into a clear human-readable musical label.
 * Example: (-5, -9, 0) -> "In E♭ (-9 st)", (-1, -2, -1) -> "In B♭ (-14 st, 8vb)".
 */
export function formatTransposeIntervalLabel(
  diatonic: number,
  chromatic: number,
  octaveChange: number
): string {
  if (diatonic === 0 && chromatic === 0 && octaveChange === 0) {
    return 'Concert';
  }
  const totalSt = chromatic + octaveChange * 12;
  const sign = totalSt > 0 ? '+' : '';

  if (diatonic === 0 && chromatic === 0) {
    if (octaveChange === 1) return 'In C (8va, +12 st)';
    if (octaveChange === -1) return 'In C (8vb, -12 st)';
    return `In C (${sign}${totalSt} st)`;
  }

  // Pitch sounded when written C is played
  const soundedC = transposeWrittenPitchToConcert('C', 0, 4, diatonic, chromatic, 0);
  const acc =
    soundedC.alter === 1 ? '♯' : soundedC.alter === -1 ? '♭' : '';
  const keyName = `${soundedC.step}${acc}`;
  const octSuffix =
    octaveChange === -1
      ? ', 8vb'
      : octaveChange === -2
      ? ', 15mb'
      : octaveChange === 1
      ? ', 8va'
      : '';
  return `In ${keyName} (${sign}${totalSt} st${octSuffix})`;
}

/**
 * Determines the exact Circle-of-Fifths key-signature offset and MusicXML <transpose>
 * intervals for an orchestral/band instrument.
 * Example: Concert G major (+1♯) -> Clarinet in B♭ (+2 fifths, diatonic -1, chromatic -2) = Written A major (+3♯).
 * Example: Concert C major (0) -> Alto Saxophone (+3 fifths, diatonic -5, chromatic -9) = Written A major (+3♯).
 */
export function getInstrumentTranspositionInfo(part: {
  name?: string;
  shortName?: string;
  section?: string;
  clef?: string;
  transposition?: string;
}): InstrumentTranspositionInfo {
  const nameText = `${part.name || ''} ${part.shortName || ''}`
    .replace(/♯/g, '#')
    .replace(/♭/g, 'b')
    .trim();
  const transText = (part.transposition || '')
    .replace(/♯/g, '#')
    .replace(/♭/g, 'b')
    .trim();
  const combined = `${transText} ${nameText}`.toLowerCase();

  // 1. Unpitched Percussion
  const isPitchedPerc = PITCHED_PERCUSSION_RX.test(nameText);
  if (
    !isPitchedPerc &&
    (part.clef === 'percussion' ||
      (part.section === 'Percussion' && UNPITCHED_PERCUSSION_RX.test(nameText)) ||
      /\bunpitched\b/i.test(transText))
  ) {
    return {
      fifthsOffset: 0,
      isUnpitched: true,
      isConcertPitch: false,
      shortTag: 'Unpitched',
      canonicalLabel: 'Unpitched',
      diatonic: 0,
      chromatic: 0,
      octaveChange: 0,
    };
  }

  // Helper builders for each transposing family
  const buildBb = (): InstrumentTranspositionInfo => {
    const is15mb =
      /\b(15mb|bass\s*sax(?:ophone)?s?|contrabass\s*clarinet)\b/i.test(combined) &&
      part.clef !== 'bass';
    const is8vb =
      !is15mb &&
      (/\b8vb\b/i.test(transText) ||
        (/\b(tenor\s*sax(?:ophone)?s?|t\.?\s*sax\.?|bass\s*clarinet(?:s)?|b\.?\s*cl\.?|baritone\s*(?:horn\s*)?t\.?c\.?|euphonium\s*t\.?c\.?)\b/i.test(
          combined
        ) &&
          part.clef !== 'bass'));
    const octaveChange = is15mb ? -2 : is8vb ? -1 : 0;
    return {
      fifthsOffset: 2,
      isUnpitched: false,
      isConcertPitch: false,
      shortTag: is15mb ? 'In B♭ (+2, 15mb)' : is8vb ? 'In B♭ (+2, 8vb)' : 'In B♭ (+2)',
      canonicalLabel: is8vb || is15mb ? 'In B♭ (8vb)' : 'In B♭',
      diatonic: -1,
      chromatic: -2,
      octaveChange,
    };
  };

  const buildEb = (): InstrumentTranspositionInfo => {
    const isEbHigh =
      /\bhigh\b/i.test(transText) ||
      /\b(eb\s*(?:cl\.?|clarinet|trumpet|tpt\.?|cornet)|(?:clarinet|trumpet|cornet).*eb|piccolo.*(?:cl|eb)|sopranino)\b/i.test(
        combined
      );
    const isEb8vb =
      !isEbHigh &&
      (/\b8vb\b/i.test(transText) ||
        /\b(baritone\s*sax(?:ophone)?s?|bari\.?\s*sax(?:ophone)?s?|b\.?\s*sax\.?|contra-?alto\s*clarinet)\b/i.test(
          combined
        ));
    return {
      fifthsOffset: 3,
      isUnpitched: false,
      isConcertPitch: false,
      shortTag: isEbHigh
        ? 'In E♭ (+3, ↑m3)'
        : isEb8vb
        ? 'In E♭ (+3, 8vb)'
        : 'In E♭ (+3)',
      canonicalLabel: isEbHigh ? 'In E♭ (High)' : isEb8vb ? 'In E♭ (8vb)' : 'In E♭',
      diatonic: isEbHigh ? 2 : -5,
      chromatic: isEbHigh ? 3 : -9,
      octaveChange: isEb8vb ? -1 : 0,
    };
  };

  const buildF = (): InstrumentTranspositionInfo => ({
    fifthsOffset: 1,
    isUnpitched: false,
    isConcertPitch: false,
    shortTag: 'In F (+1)',
    canonicalLabel: 'In F',
    diatonic: -4,
    chromatic: -7,
    octaveChange: 0,
  });

  const buildA = (): InstrumentTranspositionInfo => ({
    fifthsOffset: -3,
    isUnpitched: false,
    isConcertPitch: false,
    shortTag: 'In A (-3)',
    canonicalLabel: 'In A',
    diatonic: -2,
    chromatic: -3,
    octaveChange: 0,
  });

  const buildG = (): InstrumentTranspositionInfo => ({
    fifthsOffset: -1,
    isUnpitched: false,
    isConcertPitch: false,
    shortTag: 'In G (-1)',
    canonicalLabel: 'In G',
    diatonic: -3,
    chromatic: -5,
    octaveChange: 0,
  });

  const buildD = (): InstrumentTranspositionInfo => {
    const isHorn = /\b(horn|corno|corni|hn\.?)\b/i.test(combined);
    return {
      fifthsOffset: -2,
      isUnpitched: false,
      isConcertPitch: false,
      shortTag: 'In D (-2)',
      canonicalLabel: 'In D',
      diatonic: isHorn ? -6 : 1,
      chromatic: isHorn ? -10 : 2,
      octaveChange: 0,
    };
  };

  const buildConcert = (octaveChange: 0 | 1 | -1, explicitInC: boolean = false): InstrumentTranspositionInfo => ({
    fifthsOffset: 0,
    isUnpitched: false,
    isConcertPitch: true,
    shortTag:
      octaveChange === 1
        ? 'In C (8va)'
        : octaveChange === -1
        ? 'In C (8vb)'
        : explicitInC
        ? 'In C'
        : 'Concert',
    canonicalLabel:
      octaveChange === 1
        ? 'In C (8va)'
        : octaveChange === -1
        ? 'In C (8vb)'
        : explicitInC
        ? 'In C'
        : 'Concert Pitch',
    diatonic: 0,
    chromatic: 0,
    octaveChange,
  });

  // 2. Explicit transposition specified in `transposition` field (takes highest precedence!)
  // Note: generic "Concert Pitch" is NOT treated as an override for unmistakably transposing
  // instrument names (e.g. "Alto Saxophone"), whereas explicit "In C" IS respected!
  if (/^(?:in\s+)?c(?:\s*\(|$)/i.test(transText) || /\bin\s+c\b/i.test(transText)) {
    if (/\b8va\b/i.test(transText)) return buildConcert(1, true);
    if (/\b8vb\b/i.test(transText)) return buildConcert(-1, true);
    return buildConcert(0, true);
  }
  if (/^(?:in\s+)?b(?:b|-?flat)(?:\s|\(|$)/i.test(transText) || /\bin\s+bb\b/i.test(transText) || /\bb-?flat\b/i.test(transText)) {
    return buildBb();
  }
  if (/^(?:in\s+)?e(?:b|-?flat)(?:\s|\(|$)/i.test(transText) || /\bin\s+eb\b/i.test(transText) || /\be-?flat\b/i.test(transText)) {
    return buildEb();
  }
  if (/^(?:in\s+)?f(?:\s*\(|$)/i.test(transText) || /\bin\s+f\b/i.test(transText)) {
    return buildF();
  }
  if (/^(?:in\s+)?a(?:\s*\(|$)/i.test(transText) || /\bin\s+a\b/i.test(transText)) {
    return buildA();
  }
  if (/^(?:in\s+)?g(?:\s*\(|$)/i.test(transText) || /\bin\s+g\b/i.test(transText)) {
    return buildG();
  }
  if (/^(?:in\s+)?d(?:\s*\(|$)/i.test(transText) || /\bin\s+d\b/i.test(transText)) {
    return buildD();
  }

  // 3. Explicit key written right inside the printed instrument name (e.g. "Trumpet in C", "Clarinet in A", "Eb Clarinet")
  if (
    /\b(c\s+trumpet|trumpet\s+in\s+c|c\s+clarinet|clarinet\s+in\s+c|c\s+melody\s*sax(?:ophone)?s?|sax(?:ophone)?s?\s+in\s+c)\b/i.test(
      nameText
    )
  ) {
    return buildConcert(0, true);
  }
  if (
    /\b(clarinet|cl\.?|trumpet|tpt\.?|trp\.?|cornet|horn|corno)\s+in\s+a\b/i.test(nameText) ||
    /\ba\s+(clarinet|trumpet)\b/i.test(nameText)
  ) {
    return buildA();
  }
  if (
    /\b(trumpet|tpt\.?|trp\.?|cornet|horn|corno|clarinet)\s+in\s+d\b/i.test(nameText) ||
    /\bd\s+(trumpet|horn|clarinet)\b/i.test(nameText)
  ) {
    return buildD();
  }
  if (
    /\bin\s+eb\b/i.test(nameText) ||
    /\be-?flat\b/i.test(nameText) ||
    /\beb\s*(?:inst|clarinet|cl\.?|alto|bari|baritone|horn|sax(?:ophone)?|trumpet|tpt\.?|cornet)/i.test(
      nameText
    )
  ) {
    return buildEb();
  }
  if (
    /\bin\s+bb\b/i.test(nameText) ||
    /\bb-?flat\b/i.test(nameText) ||
    /\bbb\s*(?:inst|clarinet|cl\.?|trumpet|tpt\.?|trp\.?|cornet|flugel|sax(?:ophone)?|horn)/i.test(
      nameText
    )
  ) {
    return buildBb();
  }
  if (/\bin\s+f\b/i.test(nameText)) {
    return buildF();
  }
  if (/\bin\s+g\b/i.test(nameText)) {
    return buildG();
  }

  // 4. Standard transposing instrument defaults by instrument name (even if Gemini fell back to "Concert Pitch")
  // Saxophones (B♭: Soprano, Tenor, Bass; E♭: Alto, Baritone, Sopranino, or generic Saxophone)
  if (
    /\b(tenor\s*sax(?:ophone)?s?|t\.?\s*sax\.?|soprano\s*sax(?:ophone)?s?|s\.?\s*sax\.?|bass\s*sax(?:ophone)?s?)\b/i.test(
      nameText
    )
  ) {
    return buildBb();
  }
  if (
    /\b(alto\s*sax(?:ophone)?s?|a\.?\s*sax\.?|baritone\s*sax(?:ophone)?s?|bari\.?\s*sax(?:ophone)?s?|b\.?\s*sax\.?|sopranino\s*sax(?:ophone)?s?|sax(?:ophone)?s?|sax\.)\b/i.test(
      nameText
    )
  ) {
    return buildEb();
  }

  // E♭ Clarinets & Horns (Alto Clarinet, Contra-alto Clarinet, Tenor/Alto Horn)
  if (/\b(alto\s*clarinet(?:s)?|contra-?alto\s*clarinet|tenor\s*horn|alto\s*horn|althorn)\b/i.test(nameText)) {
    return buildEb();
  }

  // B♭ Woodwinds & Brass (Bass Clarinet, Clarinet, Trumpet, Cornet, Flugelhorn, Baritone/Euphonium T.C.)
  if (
    /\b(bass\s*clarinet(?:s)?|contrabass\s*clarinet|b\.?\s*cl\.?|clarinet(?:s)?|cl\.?|klarinet(?:te)?|trumpet(?:s)?|tromba|trombe|tpt\.?|trp\.?|cornet(?:s)?|flugelhorn(?:s)?|baritone\s*(?:horn\s*)?t\.?c\.?|euphonium\s*t\.?c\.?)\b/i.test(
      nameText
    )
  ) {
    return buildBb();
  }

  // F Instruments (French Horn / Corno, English Horn / Cor Anglais, Basset Horn)
  if (
    /\b(french\s*horn|english\s*horn|eng\.?\s*hn\.?|cor\s*anglais|basset\s*horn|f\.?\s*hn\.?)\b/i.test(
      nameText
    ) ||
    (/\b(horn|corno|corni|hn\.?)\b/i.test(nameText) &&
      !/\b(baritone\s*horn|tenor\s*horn|alto\s*horn|flugelhorn)\b/i.test(nameText))
  ) {
    return buildF();
  }

  // G Instruments (Alto Flute)
  if (/\balto\s*flute\b/i.test(nameText)) {
    return buildG();
  }

  // 5. Concert Pitch octave-transposing instruments (Piccolo 8va, Contrabass / Contrabassoon / Guitar 8vb)
  const is8va =
    /\b8va\b/i.test(transText) ||
    /\b(piccolo|picc\.?|glockenspiel|glock\.?|celesta)\b/i.test(nameText);
  if (is8va) {
    return buildConcert(1, false);
  }

  const is8vb =
    /\b8vb\b/i.test(transText) ||
    /\b(contrabass|double\s*bass|string\s*bass|contrabasso|basso|cb\.?|contrabassoon|double\s*bassoon|guitar)\b/i.test(
      nameText
    );
  if (is8vb) {
    return buildConcert(-1, false);
  }

  // 6. Default: Concert Pitch (Flute, Oboe, Bassoon, Trombone, Tuba, Violin, Viola, Cello, Piano, Harp, Timpani, etc.)
  return buildConcert(0, false);
}

/**
 * Picks up to 6 representative Concert Pitch staves on the page so Gemini Vision
 * only needs to read ONE concert-pitch key signature.
 */
export function findConcertPitchStaveHints(
  slicePartIds: number[],
  partsById: Map<
    number,
    {
      staveIndex: number;
      name: string;
      shortName: string;
      section: string;
      clef: string;
      transposition: string;
    }
  >
): { staveNumber: number; name: string; clef: string }[] {
  const hints: { staveNumber: number; name: string; clef: string }[] = [];
  for (let i = 0; i < slicePartIds.length; i++) {
    const partId = slicePartIds[i];
    const part = partsById.get(partId);
    if (!part) continue;
    const info = getInstrumentTranspositionInfo(part);
    if (info.isConcertPitch) {
      hints.push({
        staveNumber: i + 1,
        name: part.name,
        clef: part.clef,
      });
    }
  }
  return hints.slice(0, 8);
}

/**
 * Mathematically derives every stave's written Clef & Key Signature header entry
 * from a SINGLE Concert Pitch key signature (`concertFifths` in -7..+7).
 */
export function deriveStaveHeadersFromConcertKey(params: {
  concertFifths: number;
  slicePartIds: number[];
  partsById: Map<
    number,
    {
      staveIndex: number;
      name: string;
      shortName: string;
      section: string;
      clef: string;
      transposition: string;
    }
  >;
  dividers: number[];
  systemLeftX: number;
  m1StartX: number;
  hasEnsembleTimeSignature: boolean;
  widestStaveIndexOverride?: number | null;
}): StaveHeaderDetection[] {
  const {
    concertFifths,
    slicePartIds,
    partsById,
    dividers,
    systemLeftX,
    m1StartX,
    hasEnsembleTimeSignature,
    widestStaveIndexOverride,
  } = params;

  const numSlices = Math.max(0, dividers.length - 1);
  if (numSlices === 0) return [];

  const baseClefWidth = Math.max(16, Math.round((m1StartX - systemLeftX) * 0.36));
  const timeSigWidth = hasEnsembleTimeSignature ? 16 : 0;

  interface DraftEntry {
    staveIndex: number;
    exactLinesYNorm: [number, number];
    clef: DetectedClefType;
    accidentalType: AccidentalFamily;
    accidentalCount: number;
    keyLabel: string;
    isUnpitched: boolean;
  }

  const drafts: DraftEntry[] = [];
  let maxAccidentalCount = -1;

  for (let i = 0; i < numSlices; i++) {
    const partId = slicePartIds[i] ?? i + 1;
    const part = partsById.get(partId);
    const trans = part
      ? getInstrumentTranspositionInfo(part)
      : { fifthsOffset: 0, isUnpitched: false, isConcertPitch: true, shortTag: 'Concert' };

    const clef: DetectedClefType =
      part?.clef === 'treble' ||
      part?.clef === 'bass' ||
      part?.clef === 'alto' ||
      part?.clef === 'tenor' ||
      part?.clef === 'percussion'
        ? part.clef
        : 'treble';

    let accidentalType: AccidentalFamily = 'none';
    let accidentalCount = 0;
    let keyLabel = 'Unpitched';

    if (!trans.isUnpitched) {
      const writtenFifths = normalizeFifths(concertFifths + trans.fifthsOffset);
      accidentalCount = Math.abs(writtenFifths);
      accidentalType = writtenFifths > 0 ? 'sharp' : writtenFifths < 0 ? 'flat' : 'none';
      keyLabel = formatFifthsLabel(writtenFifths);
      if (accidentalCount > maxAccidentalCount) {
        maxAccidentalCount = accidentalCount;
      }
    }

    drafts.push({
      staveIndex: i + 1,
      exactLinesYNorm: [dividers[i], dividers[i + 1]],
      clef,
      accidentalType,
      accidentalCount,
      keyLabel,
      isUnpitched: trans.isUnpitched,
    });
  }

  const effectiveMaxAcc = Math.max(1, maxAccidentalCount);
  const availableForKey = Math.max(
    8,
    m1StartX - systemLeftX - baseClefWidth - timeSigWidth
  );
  const widthPerAcc = availableForKey / effectiveMaxAcc;

  let chosenWidestStave =
    widestStaveIndexOverride &&
    widestStaveIndexOverride >= 1 &&
    widestStaveIndexOverride <= drafts.length
      ? widestStaveIndexOverride
      : null;

  if (chosenWidestStave === null) {
    const firstMax = drafts.find(
      (d) => !d.isUnpitched && d.accidentalCount === maxAccidentalCount
    );
    chosenWidestStave = firstMax?.staveIndex ?? drafts[0]?.staveIndex ?? 1;
  }

  return drafts.map((d) => {
    const isWidest = d.staveIndex === chosenWidestStave;
    const clefRightX = Math.min(m1StartX, systemLeftX + baseClefWidth);
    const keyRightX = isWidest
      ? Math.max(clefRightX, m1StartX - timeSigWidth)
      : Math.min(
          m1StartX - timeSigWidth,
          Math.round(clefRightX + d.accidentalCount * widthPerAcc)
        );
    const headerEndX = isWidest ? m1StartX : Math.min(m1StartX, keyRightX + timeSigWidth);

    return {
      staveIndex: d.staveIndex,
      exactLinesYNorm: d.exactLinesYNorm,
      clef: d.clef,
      clefScore: 1,
      clefRightX,
      accidentalType: d.accidentalType,
      accidentalCount: d.accidentalCount,
      keyLabel: d.keyLabel,
      keyRightX,
      hasTimeSignature: hasEnsembleTimeSignature,
      headerEndX,
      isWidestHeader: isWidest,
    };
  });
}
