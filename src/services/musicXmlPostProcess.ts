/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * MusicXML 3.1 Post-Processor, Batch Concatenator, and Multi-Part Full-Score Merger.
 *
 * 1. Injects verified instrument names, abbreviations, General MIDI playback programs,
 *    verified clefs (with diatonic staff-position pitch remapping when homr misread the clef),
 *    derived written key signatures (with key-accidental pitch synchronization),
 *    and standard MusicXML <transpose> tags for transposing instruments.
 * 2. Concatenates unlimited multi-batch homr outputs (>30 pages) into one continuous part.
 * 3. Merges multiple transcribed instrument parts into one synchronized orchestral
 *    multi-part <score-partwise> MusicXML with orchestral section brackets and aligned measure counts.
 */

import {
  getInstrumentTranspositionInfo,
  normalizeFifths,
} from './keyTransposition';
import {
  getPercussionPresetById,
  getUniquePresetVoices,
  inferPercussionPresetId,
  PercussionPresetDefinition,
  projectHomrPitchToPercussionDisplay,
  resolvePercussionVoiceForCoordinate,
} from './percussionDrumMaps';

export interface PartXmlMetadata {
  staveIndex: number;
  name: string;
  shortName: string;
  section: string;
  clef: 'treble' | 'bass' | 'alto' | 'tenor' | 'percussion' | string;
  transposition: string;
  percussionPreset?: string;
  concertFifths: number;
  scoreTitle?: string;
  composer?: string;
  timeSignature?: string;
}

export interface FullScorePartEntry {
  part: PartXmlMetadata;
  musicxml: string;
}

export interface FullScoreMetadata {
  title: string;
  composer: string;
  concertFifths: number;
  timeSignature?: string;
}

export interface FullScoreMergeResult {
  musicxml: string;
  filename: string;
  partCount: number;
  measureCount: number;
  paddedPartsCount: number;
  totalNotes: number;
  totalRests: number;
}

const MUSICXML_HEADER =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 3.1 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">\n';

const STEPS = ['C', 'D', 'E', 'F', 'G', 'A', 'B'] as const;
const SHARP_ORDER = ['F', 'C', 'G', 'D', 'A', 'E', 'B'] as const;
const FLAT_ORDER = ['B', 'E', 'A', 'D', 'G', 'C', 'F'] as const;

type CanonicalClef = 'treble' | 'bass' | 'alto' | 'tenor' | 'percussion';

/** Bottom staff line (line 1) diatonic index = octave * 7 + stepIdx (C0 = 0) */
const CLEF_BOTTOM_LINE_DIATONIC: Record<Exclude<CanonicalClef, 'percussion'>, number> = {
  treble: 4 * 7 + 2, // E4 = 30
  alto: 3 * 7 + 3, // F3 = 24
  tenor: 3 * 7 + 1, // D3 = 22
  bass: 2 * 7 + 4, // G2 = 18
};

const ACCIDENTAL_TO_ALTER: Record<string, number> = {
  'double-sharp': 2,
  'sharp-sharp': 2,
  sharp: 1,
  natural: 0,
  flat: -1,
  'flat-flat': -2,
  'double-flat': -2,
};

const ALTER_TO_ACCIDENTAL: Record<number, string> = {
  2: 'double-sharp',
  1: 'sharp',
  0: 'natural',
  [-1]: 'flat',
  [-2]: 'flat-flat',
};

const NOTE_ELEMENTS_AFTER_ACCIDENTAL = new Set([
  'time-modification',
  'stem',
  'notehead',
  'notehead-text',
  'staff',
  'beam',
  'notations',
  'lyric',
  'play',
]);

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a)) || 1;
  let y = Math.abs(Math.round(b)) || 1;
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x || 1;
}

function lcm(a: number, b: number): number {
  const x = Math.abs(Math.round(a)) || 1;
  const y = Math.abs(Math.round(b)) || 1;
  return Math.min(960, Math.round((x / gcd(x, y)) * y));
}

function normalizeClefName(raw?: string | null): CanonicalClef {
  const c = (raw || '').toLowerCase().trim();
  if (c === 'bass' || c === 'f') return 'bass';
  if (c === 'alto') return 'alto';
  if (c === 'tenor') return 'tenor';
  if (c === 'percussion' || c === 'perc') return 'percussion';
  return 'treble';
}

function readClefElementType(
  clefEl: Element | null,
  fallbackTargetClef?: CanonicalClef
): CanonicalClef | null {
  if (!clefEl) return null;
  const sign = clefEl.querySelector('sign')?.textContent?.trim().toUpperCase() || '';
  const line = clefEl.querySelector('line')?.textContent?.trim() || '';
  if (sign === 'G') return 'treble';
  if (sign === 'F') return 'bass';
  if (sign === 'C') {
    if (line === '3') return 'alto';
    if (line === '4') return 'tenor';
    return fallbackTargetClef === 'tenor' ? 'tenor' : 'alto';
  }
  if (sign === 'PERCUSSION') return 'percussion';
  return null;
}

function computeDiatonicClefShift(
  fromClef: CanonicalClef | null,
  toClef: CanonicalClef
): number {
  if (
    !fromClef ||
    fromClef === toClef ||
    fromClef === 'percussion' ||
    toClef === 'percussion'
  ) {
    return 0;
  }
  return CLEF_BOTTOM_LINE_DIATONIC[toClef] - CLEF_BOTTOM_LINE_DIATONIC[fromClef];
}

function clefToSignAndLine(clef: CanonicalClef): { sign: string; line?: string } {
  switch (clef) {
    case 'bass':
      return { sign: 'F', line: '4' };
    case 'alto':
      return { sign: 'C', line: '3' };
    case 'tenor':
      return { sign: 'C', line: '4' };
    case 'percussion':
      return { sign: 'percussion', line: '2' };
    case 'treble':
    default:
      return { sign: 'G', line: '2' };
  }
}

function getKeySignatureAlterMap(fifths: number): Record<string, number> {
  const map: Record<string, number> = { C: 0, D: 0, E: 0, F: 0, G: 0, A: 0, B: 0 };
  const clamped = Math.max(-7, Math.min(7, Math.round(fifths)));
  if (clamped > 0) {
    for (let i = 0; i < clamped; i++) {
      map[SHARP_ORDER[i]] = 1;
    }
  } else if (clamped < 0) {
    for (let i = 0; i < -clamped; i++) {
      map[FLAT_ORDER[i]] = -1;
    }
  }
  return map;
}

function inferMidiProgram(name: string, section: string): { program: number; unpitched?: boolean } {
  const text = `${name} ${section}`.toLowerCase();
  if (/\b(piccolo|picc)\b/.test(text)) return { program: 73 };
  if (/\b(flute|fl\.?|flauto|flauti)\b/.test(text)) return { program: 74 };
  if (/\b(english\s*horn|cor\s*anglais|eng\.?\s*hn)\b/.test(text)) return { program: 70 };
  if (/\b(oboe|ob\.?|oboi)\b/.test(text)) return { program: 69 };
  if (/\b(bassoon|fagott|bsn|fg\.?)\b/.test(text)) return { program: 71 };
  if (/\b(clarinet|cl\.?|klarinet)\b/.test(text)) return { program: 72 };
  if (/\b(soprano\s*sax(?:ophone)?s?|s\.?\s*sax\.?)\b/.test(text)) return { program: 65 };
  if (/\b(alto\s*sax(?:ophone)?s?|a\.?\s*sax\.?)\b/.test(text)) return { program: 66 };
  if (/\b(tenor\s*sax(?:ophone)?s?|t\.?\s*sax\.?)\b/.test(text)) return { program: 67 };
  if (/\b(baritone\s*sax(?:ophone)?s?|bari\.?\s*sax(?:ophone)?s?|b\.?\s*sax\.?)\b/.test(text)) return { program: 68 };
  if (/\b(sax(?:ophone)?s?|sax\.)\b/.test(text)) return { program: 66 };
  if (/\b(horn|corno|corni|hn\.?)\b/.test(text)) return { program: 61 };
  if (/\b(trumpet|tromba|trombe|cornet|tpt|trp)\b/.test(text)) return { program: 57 };
  if (/\b(trombone|posaune|tbn|trb)\b/.test(text)) return { program: 58 };
  if (/\b(tuba|euphonium)\b/.test(text)) return { program: 59 };
  if (/\b(timpani|pauken|timp)\b/.test(text)) return { program: 48 };
  if (/\b(glockenspiel|glock)\b/.test(text)) return { program: 10 };
  if (/\b(xylophone|xylo)\b/.test(text)) return { program: 14 };
  if (/\b(marimba)\b/.test(text)) return { program: 13 };
  if (/\b(vibraphone|vib)\b/.test(text)) return { program: 12 };
  if (/\b(celesta)\b/.test(text)) return { program: 9 };
  if (/\b(harp|harfe|arpa)\b/.test(text)) return { program: 47 };
  if (/\b(piano|pno|klavier)\b/.test(text)) return { program: 1 };
  if (/\b(organ)\b/.test(text)) return { program: 20 };
  if (/\b(violin|violino|violini|vln|vl\.?)\b/.test(text)) return { program: 41 };
  if (/\b(viola|viole|vla|bratsche)\b/.test(text)) return { program: 42 };
  if (/\b(cello|violoncello|vc\.?|vlc)\b/.test(text)) return { program: 43 };
  if (/\b(contrabass|double\s*bass|contrabasso|basso|bass|cb\.?)\b/.test(text)) return { program: 44 };
  if (/\b(percussion|drum|cymbal|triangle|snare|tam-tam|gong|tambourine)\b/.test(text)) {
    return { program: 1, unpitched: true };
  }
  return { program: 1 };
}

function parseTimeSignatureString(ts?: string): { beats: string; beatType: string } | null {
  if (!ts) return null;
  const cleaned = ts.trim();
  const slashMatch = cleaned.match(/^(\d+)\s*\/\s*(\d+)$/);
  if (slashMatch) {
    return { beats: slashMatch[1], beatType: slashMatch[2] };
  }
  if (/^(c|common)$/i.test(cleaned)) return { beats: '4', beatType: '4' };
  if (/^(cut|alla\s*breve|¢)$/i.test(cleaned)) return { beats: '2', beatType: '2' };
  return null;
}

function parseXmlDocument(xmlText: string): Document | null {
  if (!xmlText || !xmlText.trim()) return null;
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText, 'application/xml');
  if (doc.querySelector('parsererror')) {
    return null;
  }
  return doc;
}

function serializeMusicXmlDocument(doc: Document): string {
  const serializer = new XMLSerializer();
  let body = serializer.serializeToString(doc.documentElement);
  // Remove redundant xmlns="" if DOMParser/createElementNS produced any
  body = body.replace(/\s+xmlns=""/g, '');
  return `${MUSICXML_HEADER}${body}\n`;
}

function createTextEl(doc: Document, tag: string, text: string): Element {
  const el = doc.createElement(tag);
  el.textContent = text;
  return el;
}

function getDirectChildrenByTag(parent: Element, tagName: string): Element[] {
  const results: Element[] = [];
  for (let i = 0; i < parent.children.length; i++) {
    const child = parent.children[i];
    if (child.tagName === tagName) results.push(child);
  }
  return results;
}

function getFirstDirectChild(parent: Element, tagName: string): Element | null {
  for (let i = 0; i < parent.children.length; i++) {
    if (parent.children[i].tagName === tagName) return parent.children[i];
  }
  return null;
}

/**
 * Ensures <attributes> children strictly follow MusicXML XSD element order:
 * footnote, level, divisions, key, time, staves, part-symbol, instruments, clef, staff-details, transpose, directive, measure-style
 */
const ATTRIBUTES_ORDER = [
  'footnote',
  'level',
  'divisions',
  'key',
  'time',
  'staves',
  'part-symbol',
  'instruments',
  'clef',
  'staff-details',
  'transpose',
  'directive',
  'measure-style',
];

function reorderAttributesChildren(attrEl: Element): void {
  const children = Array.from(attrEl.children);
  children.sort((a, b) => {
    const ia = ATTRIBUTES_ORDER.indexOf(a.tagName);
    const ib = ATTRIBUTES_ORDER.indexOf(b.tagName);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
  for (const child of children) {
    attrEl.appendChild(child);
  }
}

function upsertElement(
  doc: Document,
  parent: Element,
  tagName: string,
  builder: (el: Element) => void
): Element {
  let el = getFirstDirectChild(parent, tagName);
  if (!el) {
    el = doc.createElement(tagName);
    parent.appendChild(el);
  } else {
    while (el.firstChild) el.removeChild(el.firstChild);
  }
  builder(el);
  return el;
}

function scaleMeasureDurations(measureEl: Element, factor: number): void {
  if (factor === 1) return;
  const durNodes = Array.from(measureEl.querySelectorAll('duration'));
  for (const durEl of durNodes) {
    const raw = parseInt(durEl.textContent?.trim() || '', 10);
    if (Number.isFinite(raw) && raw > 0) {
      durEl.textContent = String(Math.round(raw * factor));
    }
  }
}

function readFirstDivisions(partEl: Element): number {
  const divEl = partEl.querySelector('attributes > divisions');
  const parsed = parseInt(divEl?.textContent?.trim() || '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 4;
}

/**
 * Concatenates multiple single-part MusicXML outputs (from multi-batch homr runs on long scores >10 pages)
 * into one continuous single-part MusicXML document with unified divisions and sequential measure numbers.
 */
export function concatenateBatchMusicXmls(xmlChunks: string[]): string {
  const validDocs = xmlChunks
    .map((x) => parseXmlDocument(x))
    .filter((d): d is Document => Boolean(d));

  if (validDocs.length === 0) return xmlChunks[0] || '';
  if (validDocs.length === 1) return serializeMusicXmlDocument(validDocs[0]);

  const partDivisions = validDocs.map((d) => {
    const partEl = d.querySelector('part');
    return partEl ? readFirstDivisions(partEl) : 4;
  });

  const targetDivisions = partDivisions.reduce((acc, v) => lcm(acc, v), 1);
  const baseDoc = validDocs[0];
  const basePart = baseDoc.querySelector('part');
  if (!basePart) return serializeMusicXmlDocument(baseDoc);

  // Track active signature state so redundant batch-boundary repeats are stripped cleanly
  let activeKeyFifths: string | null = null;
  let activeTimeKey: string | null = null;
  let activeClefKey: string | null = null;

  const baseScale = targetDivisions / (partDivisions[0] || 1);
  const baseMeasures = getDirectChildrenByTag(basePart, 'measure');
  let measureCounter = 0;

  for (let i = 0; i < baseMeasures.length; i++) {
    const m = baseMeasures[i];
    measureCounter++;
    m.setAttribute('number', String(measureCounter));
    if (baseScale !== 1) scaleMeasureDurations(m, baseScale);

    const attr = getFirstDirectChild(m, 'attributes');
    if (attr) {
      const divEl = getFirstDirectChild(attr, 'divisions');
      if (i === 0) {
        if (divEl) divEl.textContent = String(targetDivisions);
        else attr.insertBefore(createTextEl(baseDoc, 'divisions', String(targetDivisions)), attr.firstChild);
      } else if (divEl) {
        divEl.remove();
      }

      const keyFifths = attr.querySelector('key > fifths')?.textContent?.trim();
      if (keyFifths !== undefined) activeKeyFifths = keyFifths;

      const beats = attr.querySelector('time > beats')?.textContent?.trim();
      const beatType = attr.querySelector('time > beat-type')?.textContent?.trim();
      if (beats && beatType) activeTimeKey = `${beats}/${beatType}`;

      const clefSign = attr.querySelector('clef > sign')?.textContent?.trim();
      const clefLine = attr.querySelector('clef > line')?.textContent?.trim() || '';
      if (clefSign) activeClefKey = `${clefSign}:${clefLine}`;
    }
  }

  // Append measures from subsequent batches
  for (let bIdx = 1; bIdx < validDocs.length; bIdx++) {
    const chunkDoc = validDocs[bIdx];
    const chunkPart = chunkDoc.querySelector('part');
    if (!chunkPart) continue;

    const scale = targetDivisions / (partDivisions[bIdx] || 1);
    const chunkMeasures = getDirectChildrenByTag(chunkPart, 'measure');

    for (let mIdx = 0; mIdx < chunkMeasures.length; mIdx++) {
      const imported = baseDoc.importNode(chunkMeasures[mIdx], true) as Element;
      measureCounter++;
      imported.setAttribute('number', String(measureCounter));
      if (scale !== 1) scaleMeasureDurations(imported, scale);

      const attr = getFirstDirectChild(imported, 'attributes');
      if (attr) {
        // Divisions already unified at Measure 1
        const divEl = getFirstDirectChild(attr, 'divisions');
        if (divEl) divEl.remove();

        // Remove redundant key/time/clef on batch start if unchanged
        const keyEl = getFirstDirectChild(attr, 'key');
        const keyFifths = keyEl?.querySelector('fifths')?.textContent?.trim();
        if (keyEl && keyFifths !== undefined) {
          if (keyFifths === activeKeyFifths) {
            keyEl.remove();
          } else {
            activeKeyFifths = keyFifths;
          }
        }

        const timeEl = getFirstDirectChild(attr, 'time');
        const beats = timeEl?.querySelector('beats')?.textContent?.trim();
        const beatType = timeEl?.querySelector('beat-type')?.textContent?.trim();
        if (timeEl && beats && beatType) {
          const tk = `${beats}/${beatType}`;
          if (tk === activeTimeKey) {
            timeEl.remove();
          } else {
            activeTimeKey = tk;
          }
        }

        const clefEl = getFirstDirectChild(attr, 'clef');
        const clefSign = clefEl?.querySelector('sign')?.textContent?.trim();
        const clefLine = clefEl?.querySelector('line')?.textContent?.trim() || '';
        if (clefEl && clefSign) {
          const ck = `${clefSign}:${clefLine}`;
          if (ck === activeClefKey) {
            clefEl.remove();
          } else {
            activeClefKey = ck;
          }
        }

        if (attr.children.length === 0) {
          attr.remove();
        }
      }

      basePart.appendChild(imported);
    }
  }

  return serializeMusicXmlDocument(baseDoc);
}

/**
 * Post-processes a single-part MusicXML string returned by homr to inject:
 * - Score work title & composer
 * - Verified instrument name, abbreviation, and MIDI playback program
 * - Verified clef (with diatonic staff-line pitch remapping if homr misread the clef)
 * - Derived written key signature from Concert Pitch (with key-accidental pitch sync)
 * - Standard MusicXML <transpose> playback/concert-pitch tag for transposing instruments
 */
export function postProcessPartMusicXml(rawXml: string, meta: PartXmlMetadata): string {
  const doc = parseXmlDocument(rawXml);
  if (!doc) return rawXml;

  const root = doc.documentElement;
  if (!root || root.tagName !== 'score-partwise') {
    return rawXml;
  }
  root.setAttribute('version', '3.1');

  const transInfo = getInstrumentTranspositionInfo({
    name: meta.name,
    shortName: meta.shortName,
    section: meta.section,
    clef: meta.clef,
    transposition: meta.transposition,
  });

  const targetClef: CanonicalClef = transInfo.isUnpitched
    ? 'percussion'
    : normalizeClefName(meta.clef);
  const targetWrittenFifths = transInfo.isUnpitched
    ? 0
    : normalizeFifths(meta.concertFifths + transInfo.fifthsOffset);

  const activePercPreset = transInfo.isUnpitched
    ? getPercussionPresetById(
        inferPercussionPresetId({
          name: meta.name,
          shortName: meta.shortName,
          section: meta.section,
          percussionPreset: meta.percussionPreset,
        })
      )
    : null;

  // 1. Ensure <work> and <identification> headers appear before <part-list>
  const partListEl = getFirstDirectChild(root, 'part-list');

  if (meta.scoreTitle) {
    let workEl = getFirstDirectChild(root, 'work');
    if (!workEl) {
      workEl = doc.createElement('work');
      root.insertBefore(workEl, partListEl || root.firstChild);
    }
    upsertElement(doc, workEl, 'work-title', (el) => {
      el.textContent = meta.scoreTitle!;
    });
  }

  let identEl = getFirstDirectChild(root, 'identification');
  if (!identEl) {
    identEl = doc.createElement('identification');
    root.insertBefore(identEl, partListEl || root.firstChild);
  }
  if (meta.composer) {
    const existingCreators = getDirectChildrenByTag(identEl, 'creator');
    let composerEl = existingCreators.find((c) => c.getAttribute('type') === 'composer');
    if (!composerEl) {
      composerEl = doc.createElement('creator');
      composerEl.setAttribute('type', 'composer');
      identEl.insertBefore(composerEl, identEl.firstChild);
    }
    composerEl.textContent = meta.composer;
  }
  upsertElement(doc, identEl, 'encoding', (encEl) => {
    encEl.appendChild(createTextEl(doc, 'software', 'Partitura'));
  });

  // 2. Populate <part-list><score-part id="P1"> with verified instrument name, abbreviation, MIDI program
  const partEl = getFirstDirectChild(root, 'part');
  const partId = partEl?.getAttribute('id') || 'P1';
  if (partEl) partEl.setAttribute('id', partId);

  let resolvedPartList = partListEl;
  if (!resolvedPartList) {
    resolvedPartList = doc.createElement('part-list');
    root.insertBefore(resolvedPartList, partEl || null);
  }

  let scorePartEl = getFirstDirectChild(resolvedPartList, 'score-part');
  if (!scorePartEl) {
    scorePartEl = doc.createElement('score-part');
    resolvedPartList.appendChild(scorePartEl);
  }
  scorePartEl.setAttribute('id', partId);
  while (scorePartEl.firstChild) scorePartEl.removeChild(scorePartEl.firstChild);

  scorePartEl.appendChild(createTextEl(doc, 'part-name', meta.name || 'Part 1'));
  if (meta.shortName) {
    scorePartEl.appendChild(createTextEl(doc, 'part-abbreviation', meta.shortName));
  }

  if (transInfo.isUnpitched && activePercPreset) {
    populateUnpitchedScorePartInstruments(doc, scorePartEl, partId, activePercPreset);
  } else {
    const instId = `${partId}-I1`;
    const scoreInstEl = doc.createElement('score-instrument');
    scoreInstEl.setAttribute('id', instId);
    scoreInstEl.appendChild(createTextEl(doc, 'instrument-name', meta.name || 'Part 1'));
    scorePartEl.appendChild(scoreInstEl);

    const midiInfo = inferMidiProgram(meta.name, meta.section);
    const midiInstEl = doc.createElement('midi-instrument');
    midiInstEl.setAttribute('id', instId);
    midiInstEl.appendChild(createTextEl(doc, 'midi-channel', midiInfo.unpitched ? '10' : '1'));
    midiInstEl.appendChild(createTextEl(doc, 'midi-program', String(midiInfo.program)));
    scorePartEl.appendChild(midiInstEl);
  }

  // 3. Patch Measure 1 <attributes> (divisions, key, time, clef, transpose) & align pitches if clef/key were misread
  if (!partEl) {
    return serializeMusicXmlDocument(doc);
  }

  const measures = getDirectChildrenByTag(partEl, 'measure');
  if (measures.length === 0) {
    return serializeMusicXmlDocument(doc);
  }

  const m1 = measures[0];
  let m1Attr = getFirstDirectChild(m1, 'attributes');
  if (!m1Attr) {
    m1Attr = doc.createElement('attributes');
    m1.insertBefore(m1Attr, m1.firstChild);
  }

  // Ensure <divisions> exists
  if (!getFirstDirectChild(m1Attr, 'divisions')) {
    m1Attr.appendChild(createTextEl(doc, 'divisions', '4'));
  }

  // Detect what homr originally thought the clef & key were on System 1
  const existingClefEl = getFirstDirectChild(m1Attr, 'clef');
  const homrClef = readClefElementType(existingClefEl, targetClef) || 'treble';

  const existingKeyEl = getFirstDirectChild(m1Attr, 'key');
  const homrFifthsRaw = existingKeyEl?.querySelector('fifths')?.textContent?.trim();
  const homrFifths =
    homrFifthsRaw !== undefined && homrFifthsRaw !== '' && Number.isFinite(parseInt(homrFifthsRaw, 10))
      ? parseInt(homrFifthsRaw, 10)
      : null;

  // Compute diatonic clef correction if homr misread the clef (e.g. read Bass or Alto as Treble)
  const diatonicClefShift = computeDiatonicClefShift(homrClef, targetClef);

  const initialKeyWasMisread =
    !transInfo.isUnpitched && (homrFifths === null || homrFifths !== targetWrittenFifths);

  // Write verified <key>
  if (!transInfo.isUnpitched) {
    upsertElement(doc, m1Attr, 'key', (keyEl) => {
      keyEl.appendChild(createTextEl(doc, 'fifths', String(targetWrittenFifths)));
    });
  } else {
    upsertElement(doc, m1Attr, 'key', (keyEl) => {
      keyEl.appendChild(createTextEl(doc, 'fifths', '0'));
    });
  }

  // Ensure <time> exists if homr missed it
  if (!getFirstDirectChild(m1Attr, 'time')) {
    const parsedTs = parseTimeSignatureString(meta.timeSignature);
    if (parsedTs) {
      upsertElement(doc, m1Attr, 'time', (timeEl) => {
        timeEl.appendChild(createTextEl(doc, 'beats', parsedTs.beats));
        timeEl.appendChild(createTextEl(doc, 'beat-type', parsedTs.beatType));
      });
    }
  }

  // Write verified <clef>
  const clefSpec = clefToSignAndLine(targetClef);
  upsertElement(doc, m1Attr, 'clef', (clefEl) => {
    clefEl.appendChild(createTextEl(doc, 'sign', clefSpec.sign));
    if (clefSpec.line) {
      clefEl.appendChild(createTextEl(doc, 'line', clefSpec.line));
    }
  });

  // Inject MusicXML <transpose> tag for transposing / octave-transposing instruments
  const existingTranspose = getFirstDirectChild(m1Attr, 'transpose');
  if (
    !transInfo.isUnpitched &&
    (transInfo.diatonic !== 0 ||
      transInfo.chromatic !== 0 ||
      transInfo.octaveChange !== 0)
  ) {
    upsertElement(doc, m1Attr, 'transpose', (trEl) => {
      trEl.appendChild(createTextEl(doc, 'diatonic', String(transInfo.diatonic)));
      trEl.appendChild(createTextEl(doc, 'chromatic', String(transInfo.chromatic)));
      if (transInfo.octaveChange !== 0) {
        trEl.appendChild(createTextEl(doc, 'octave-change', String(transInfo.octaveChange)));
      }
    });
  } else if (existingTranspose) {
    existingTranspose.remove();
  }

  reorderAttributesChildren(m1Attr);

  // 4. Remap diatonic pitches (if clef misread on any system/strip), preserve homr accidentals,
  //    reconcile key-signature <alter>, apply barline carry-over, and emit valid <accidental> tags.
  //    For unpitched percussion, project homr staff positions onto canonical percussion-clef
  //    <unpitched> tags with MuseScore drum-map <instrument> and <notehead> tags.
  const keyAlterMap = getKeySignatureAlterMap(targetWrittenFifths);
  const initialHomrKeyMap = getKeySignatureAlterMap(homrFifths ?? 0);
  const homrBakedKeySig =
    !transInfo.isUnpitched && detectHomrBakedKeySignature(measures, initialHomrKeyMap);

  let activeShift = diatonicClefShift;
  let activeHomrClef: CanonicalClef = homrClef;
  const activeKeyMap = keyAlterMap;
  let homrActiveKeyMap = initialHomrKeyMap;
  let activeKeyWasMisread = initialKeyWasMisread;
  const tiedAlters = new Map<string, number>();

  for (let mIdx = 0; mIdx < measures.length; mIdx++) {
    const m = measures[mIdx];
    m.setAttribute('number', String(mIdx + 1));

    // Check subsequent measures for strip-boundary clef or key guesses from homr:
    // Lock the output part to the verified Step 2 targetClef and targetWrittenFifths while
    // updating activeShift and homrActiveKeyMap to match whatever clef/key homr guessed on that strip.
    if (mIdx > 0) {
      const mAttr = getFirstDirectChild(m, 'attributes');
      if (mAttr) {
        const subClef = getFirstDirectChild(mAttr, 'clef');
        if (subClef) {
          const subClefType = readClefElementType(subClef, targetClef);
          if (subClefType) {
            activeHomrClef = subClefType;
            if (!transInfo.isUnpitched) {
              activeShift = computeDiatonicClefShift(subClefType, targetClef);
            }
          }
          subClef.remove();
        }

        const subKey = getFirstDirectChild(mAttr, 'key');
        if (subKey) {
          if (!transInfo.isUnpitched) {
            const subFifthsRaw = subKey.querySelector('fifths')?.textContent?.trim();
            const subFifths = subFifthsRaw !== undefined ? parseInt(subFifthsRaw, 10) : NaN;
            if (Number.isFinite(subFifths)) {
              homrActiveKeyMap = getKeySignatureAlterMap(subFifths);
              activeKeyWasMisread = subFifths !== targetWrittenFifths;
            }
          }
          subKey.remove();
        }

        if (mAttr.children.length === 0) {
          mAttr.remove();
        }
      }
    }

    if (transInfo.isUnpitched && activePercPreset) {
      convertMeasureToUnpitchedPercussion(
        doc,
        m,
        partId,
        activePercPreset,
        activeHomrClef
      );
      continue;
    }

    reconcileMeasurePitchesAndAccidentals(doc, m, {
      activeShift,
      activeKeyMap,
      homrActiveKeyMap,
      keyWasMisread: activeKeyWasMisread,
      homrBakedKeySig,
      tiedAlters,
    });
  }

  return serializeMusicXmlDocument(doc);
}

/**
 * Emits all `<score-instrument>` and `<midi-instrument>` blocks for a MuseScore unpitched
 * percussion preset onto `<score-part id="...">`, using 1-based `<midi-unpitched>` values
 * on General MIDI Channel 10 as required by the MusicXML 3.1 specification.
 */
function populateUnpitchedScorePartInstruments(
  doc: Document,
  scorePartEl: Element,
  partId: string,
  preset: PercussionPresetDefinition
): void {
  const uniqueVoices = getUniquePresetVoices(preset);

  // MusicXML 3.1 XSD requires all <score-instrument> elements before any <midi-instrument> elements
  for (const v of uniqueVoices) {
    const instId = `${partId}-${v.voiceKey}`;
    const scoreInstEl = doc.createElement('score-instrument');
    scoreInstEl.setAttribute('id', instId);
    scoreInstEl.appendChild(createTextEl(doc, 'instrument-name', v.instrumentName));
    scorePartEl.appendChild(scoreInstEl);
  }

  for (const v of uniqueVoices) {
    const instId = `${partId}-${v.voiceKey}`;
    const midiInstEl = doc.createElement('midi-instrument');
    midiInstEl.setAttribute('id', instId);
    midiInstEl.appendChild(createTextEl(doc, 'midi-channel', '10'));
    midiInstEl.appendChild(createTextEl(doc, 'midi-program', '1'));
    // MusicXML 3.1 <midi-unpitched> is 1-based (1..128) = 0-based General MIDI pitch + 1
    const xmlMidiUnpitched = Math.max(1, Math.min(128, Math.round(v.gmMidiPitch) + 1));
    midiInstEl.appendChild(createTextEl(doc, 'midi-unpitched', String(xmlMidiUnpitched)));
    scorePartEl.appendChild(midiInstEl);
  }
}

const NOTE_ELEMENTS_AFTER_INSTRUMENT = new Set([
  'footnote',
  'level',
  'voice',
  'type',
  'dot',
  'accidental',
  'time-modification',
  'stem',
  'notehead',
  'notehead-text',
  'staff',
  'beam',
  'notations',
  'lyric',
  'play',
]);

const NOTE_ELEMENTS_AFTER_NOTEHEAD = new Set([
  'notehead-text',
  'staff',
  'beam',
  'notations',
  'lyric',
  'play',
]);

/**
 * Converts all non-rest `<note>` elements inside a measure into MusicXML 3.1 `<unpitched>`
 * percussion notation with `<display-step>`, `<display-octave>`, `<instrument id="..."/>`,
 * and `<notehead>` tags following the selected MuseScore percussion readout preset.
 */
function convertMeasureToUnpitchedPercussion(
  doc: Document,
  measureEl: Element,
  partId: string,
  preset: PercussionPresetDefinition,
  activeHomrClef: CanonicalClef
): void {
  const notes = getDirectChildrenByTag(measureEl, 'note');

  for (const noteEl of notes) {
    if (getFirstDirectChild(noteEl, 'rest')) {
      continue;
    }

    const pitchEl = getFirstDirectChild(noteEl, 'pitch');
    const existingUnpitchedEl = getFirstDirectChild(noteEl, 'unpitched');

    let projectedStep: 'C' | 'D' | 'E' | 'F' | 'G' | 'A' | 'B' = 'C';
    let projectedOctave = 5;

    if (pitchEl) {
      const rawStep = (getFirstDirectChild(pitchEl, 'step')?.textContent || 'C')
        .trim()
        .toUpperCase();
      const rawOctaveParsed = parseInt(
        getFirstDirectChild(pitchEl, 'octave')?.textContent?.trim() || '4',
        10
      );
      const rawOctave = Number.isFinite(rawOctaveParsed) ? rawOctaveParsed : 4;
      const projected = projectHomrPitchToPercussionDisplay(
        rawStep,
        rawOctave,
        activeHomrClef
      );
      projectedStep = projected.displayStep;
      projectedOctave = projected.displayOctave;
    } else if (existingUnpitchedEl) {
      const ds = (getFirstDirectChild(existingUnpitchedEl, 'display-step')?.textContent || 'C')
        .trim()
        .toUpperCase();
      if (STEPS.includes(ds as (typeof STEPS)[number])) {
        projectedStep = ds as (typeof STEPS)[number];
      }
      const doParsed = parseInt(
        getFirstDirectChild(existingUnpitchedEl, 'display-octave')?.textContent?.trim() || '5',
        10
      );
      if (Number.isFinite(doParsed)) {
        projectedOctave = doParsed;
      }
    } else {
      continue;
    }

    const resolved = resolvePercussionVoiceForCoordinate(
      preset,
      projectedStep,
      projectedOctave
    );
    const voice = resolved.voice;
    const finalStep = voice.displayStep;
    const finalOctave = voice.displayOctave;

    // 1. Replace <pitch> (or update <unpitched>) with canonical <unpitched>
    const unpitchedEl = doc.createElement('unpitched');
    unpitchedEl.appendChild(createTextEl(doc, 'display-step', finalStep));
    unpitchedEl.appendChild(createTextEl(doc, 'display-octave', String(finalOctave)));

    if (pitchEl) {
      noteEl.replaceChild(unpitchedEl, pitchEl);
    } else if (existingUnpitchedEl) {
      noteEl.replaceChild(unpitchedEl, existingUnpitchedEl);
    }

    // 2. Remove any stray <accidental> element from unpitched percussion notes
    const accEl = getFirstDirectChild(noteEl, 'accidental');
    if (accEl) accEl.remove();

    // 3. Upsert <instrument id="P1-I38"/> in strict MusicXML 3.1 XSD sequence
    const targetInstId = `${partId}-${voice.voiceKey}`;
    let instEl = getFirstDirectChild(noteEl, 'instrument');
    if (!instEl) {
      instEl = doc.createElement('instrument');
      let instAnchor: Element | null = null;
      for (const child of Array.from(noteEl.children)) {
        if (NOTE_ELEMENTS_AFTER_INSTRUMENT.has(child.tagName.toLowerCase())) {
          instAnchor = child;
          break;
        }
      }
      noteEl.insertBefore(instEl, instAnchor);
    }
    instEl.setAttribute('id', targetInstId);

    // 4. Upsert or remove <notehead> in strict MusicXML 3.1 XSD sequence
    const existingNotehead = getFirstDirectChild(noteEl, 'notehead');
    if (voice.notehead !== 'normal') {
      if (existingNotehead) {
        existingNotehead.textContent = voice.notehead;
      } else {
        const nhEl = createTextEl(doc, 'notehead', voice.notehead);
        let nhAnchor: Element | null = null;
        for (const child of Array.from(noteEl.children)) {
          if (NOTE_ELEMENTS_AFTER_NOTEHEAD.has(child.tagName.toLowerCase())) {
            nhAnchor = child;
            break;
          }
        }
        noteEl.insertBefore(nhEl, nhAnchor);
      }
    } else if (existingNotehead) {
      existingNotehead.remove();
    }
  }
}

function setPitchElementsInOrder(
  doc: Document,
  pitchEl: Element,
  step: string,
  octave: number,
  desiredAlter: number
): void {
  const stepEl = getFirstDirectChild(pitchEl, 'step');
  const octaveEl = getFirstDirectChild(pitchEl, 'octave');
  if (!stepEl || !octaveEl) return;

  stepEl.textContent = step;
  octaveEl.textContent = String(octave);

  let alterEl = getFirstDirectChild(pitchEl, 'alter');
  if (desiredAlter !== 0) {
    if (!alterEl) {
      alterEl = createTextEl(doc, 'alter', String(desiredAlter));
    } else {
      alterEl.textContent = String(desiredAlter);
    }
    // Enforce valid MusicXML 3.1 <pitch> child order: <step>, <alter>?, <octave>
    if (alterEl.nextElementSibling !== octaveEl) {
      pitchEl.insertBefore(alterEl, octaveEl);
    }
  } else if (alterEl) {
    alterEl.remove();
  }
}

function setOrRemoveAccidentalElement(
  doc: Document,
  noteEl: Element,
  accidentalName: string | null
): void {
  const existing = getFirstDirectChild(noteEl, 'accidental');
  if (!accidentalName) {
    if (existing) existing.remove();
    return;
  }
  if (existing) {
    existing.textContent = accidentalName;
    return;
  }
  const accEl = createTextEl(doc, 'accidental', accidentalName);
  let anchor: Element | null = null;
  for (const child of Array.from(noteEl.children)) {
    if (NOTE_ELEMENTS_AFTER_ACCIDENTAL.has(child.tagName.toLowerCase())) {
      anchor = child;
      break;
    }
  }
  noteEl.insertBefore(accEl, anchor);
}

function hasNoteTieType(noteEl: Element, tieType: 'start' | 'stop'): boolean {
  for (const child of getDirectChildrenByTag(noteEl, 'tie')) {
    if (child.getAttribute('type') === tieType) return true;
  }
  for (const notation of getDirectChildrenByTag(noteEl, 'notations')) {
    for (const tied of getDirectChildrenByTag(notation, 'tied')) {
      if (tied.getAttribute('type') === tieType) return true;
    }
  }
  return false;
}

/**
 * Checks whether homr already baked its detected key signature's <alter> values onto notes
 * (as homr's transformer normally does when it detects a non-C key signature).
 */
function detectHomrBakedKeySignature(
  measures: Element[],
  homrKeyMap: Record<string, number>
): boolean {
  let matchingKeyAlterCount = 0;
  for (const m of measures) {
    for (const noteEl of getDirectChildrenByTag(m, 'note')) {
      const pitchEl = getFirstDirectChild(noteEl, 'pitch');
      if (!pitchEl) continue;
      const step = (getFirstDirectChild(pitchEl, 'step')?.textContent || '').trim().toUpperCase();
      const expected = homrKeyMap[step] ?? 0;
      if (expected === 0) continue;
      const alterRaw = getFirstDirectChild(pitchEl, 'alter')?.textContent?.trim();
      if (alterRaw !== undefined && alterRaw !== '') {
        const parsed = parseInt(alterRaw, 10);
        if (Number.isFinite(parsed) && parsed === expected) {
          matchingKeyAlterCount++;
          if (matchingKeyAlterCount >= 1) return true;
        }
      }
    }
  }
  return false;
}

interface MeasureAccidentalContext {
  activeShift: number;
  activeKeyMap: Record<string, number>;
  homrActiveKeyMap: Record<string, number>;
  keyWasMisread: boolean;
  homrBakedKeySig: boolean;
  tiedAlters: Map<string, number>;
}

function reconcileMeasurePitchesAndAccidentals(
  doc: Document,
  measureEl: Element,
  ctx: MeasureAccidentalContext
): void {
  // In-measure accidental memory and currently printed accidental state per staff+pitch
  const measureAccidentals = new Map<string, number>();
  const printedState = new Map<string, number>();
  const notes = getDirectChildrenByTag(measureEl, 'note');

  for (const noteEl of notes) {
    const pitchEl = getFirstDirectChild(noteEl, 'pitch');
    if (!pitchEl) continue;

    const stepEl = getFirstDirectChild(pitchEl, 'step');
    const octaveEl = getFirstDirectChild(pitchEl, 'octave');
    if (!stepEl || !octaveEl) continue;

    const origStep = (stepEl.textContent || 'C').trim().toUpperCase();
    const origOctaveRaw = parseInt(octaveEl.textContent?.trim() || '4', 10);
    const origOctave = Number.isFinite(origOctaveRaw) ? origOctaveRaw : 4;

    // Read raw homr <alter> and any existing <accidental> BEFORE applying clef remap
    const rawAlterEl = getFirstDirectChild(pitchEl, 'alter');
    const rawAlterText = rawAlterEl?.textContent?.trim() ?? '';
    const rawAlterParsed = rawAlterText !== '' ? parseInt(rawAlterText, 10) : NaN;
    const hasRawAlterEl = rawAlterEl !== null && Number.isFinite(rawAlterParsed);
    const rawAlterVal = hasRawAlterEl ? rawAlterParsed : 0;

    const accEl = getFirstDirectChild(noteEl, 'accidental');
    const accText = accEl?.textContent?.trim().toLowerCase() || '';
    const hasExplicitAccEl =
      accText !== '' && Object.prototype.hasOwnProperty.call(ACCIDENTAL_TO_ALTER, accText);

    // Apply diatonic staff-line shift when homr misread the clef
    let step = origStep;
    let octave = origOctave;
    if (ctx.activeShift !== 0) {
      const idx = STEPS.indexOf(step as (typeof STEPS)[number]);
      if (idx !== -1) {
        const shifted = octave * 7 + idx + ctx.activeShift;
        const nextOctave = Math.floor(shifted / 7);
        const nextIdx = ((shifted % 7) + 7) % 7;
        step = STEPS[nextIdx];
        octave = Math.max(0, Math.min(8, nextOctave));
      }
    }

    const staff = getFirstDirectChild(noteEl, 'staff')?.textContent?.trim() || '1';
    const voice = getFirstDirectChild(noteEl, 'voice')?.textContent?.trim() || '1';
    const pitchKey = `${staff}:${step}:${octave}`;
    const tieKey = `${staff}:${voice}:${step}:${octave}`;

    const isTieStop = hasNoteTieType(noteEl, 'stop');
    const isTieStart = hasNoteTieType(noteEl, 'start');

    const homrExpectedKeyAlter = ctx.homrActiveKeyMap[origStep] ?? 0;
    const targetKeyAlter = ctx.activeKeyMap[step] ?? 0;

    // homr never emits <accidental>; it encodes explicit accidentals ONLY in <pitch><alter>:
    // - <alter>0</alter> is emitted ONLY when homr's transformer detected an explicit natural ("N")
    // - <alter>1|-1|2|-2</alter> differing from homr's own key signature is an explicit chromatic accidental
    const isExplicitNaturalFromHomr = hasRawAlterEl && rawAlterVal === 0;
    const isExplicitChromaticFromHomr =
      hasRawAlterEl &&
      (rawAlterVal !== homrExpectedKeyAlter ||
        (!ctx.keyWasMisread &&
          ctx.activeShift === 0 &&
          measureAccidentals.has(pitchKey) &&
          rawAlterVal !== measureAccidentals.get(pitchKey)));
    const isOmittedNaturalFromHomr =
      !hasRawAlterEl &&
      !ctx.keyWasMisread &&
      ctx.activeShift === 0 &&
      ctx.homrBakedKeySig &&
      homrExpectedKeyAlter !== 0 &&
      !measureAccidentals.has(pitchKey);

    let desiredAlter: number;
    if (hasExplicitAccEl) {
      desiredAlter = ACCIDENTAL_TO_ALTER[accText];
      measureAccidentals.set(pitchKey, desiredAlter);
    } else if (isExplicitNaturalFromHomr || isExplicitChromaticFromHomr) {
      desiredAlter = rawAlterVal;
      measureAccidentals.set(pitchKey, desiredAlter);
    } else if (isOmittedNaturalFromHomr) {
      desiredAlter = 0;
      measureAccidentals.set(pitchKey, 0);
    } else if (isTieStop && ctx.tiedAlters.has(tieKey)) {
      desiredAlter = ctx.tiedAlters.get(tieKey)!;
    } else if (measureAccidentals.has(pitchKey)) {
      desiredAlter = measureAccidentals.get(pitchKey)!;
    } else if (!ctx.keyWasMisread && ctx.activeShift === 0 && hasRawAlterEl) {
      desiredAlter = rawAlterVal;
    } else {
      desiredAlter = targetKeyAlter;
    }

    // Write canonical <step>, optional <alter>, <octave>
    setPitchElementsInOrder(doc, pitchEl, step, octave, desiredAlter);

    // Emit or clean up <accidental> relative to the currently active printed state in this measure
    const prevPrinted = printedState.has(pitchKey) ? printedState.get(pitchKey)! : targetKeyAlter;
    const isCrossBarTiedContinuation =
      isTieStop && ctx.tiedAlters.has(tieKey) && desiredAlter === ctx.tiedAlters.get(tieKey)!;

    if (isCrossBarTiedContinuation) {
      // Do not re-print an accidental on a tied note continuation
      setOrRemoveAccidentalElement(doc, noteEl, null);
    } else if (desiredAlter !== prevPrinted) {
      const accName = ALTER_TO_ACCIDENTAL[desiredAlter] ?? null;
      setOrRemoveAccidentalElement(doc, noteEl, accName);
      printedState.set(pitchKey, desiredAlter);
    } else {
      setOrRemoveAccidentalElement(doc, noteEl, null);
    }

    if (isTieStart) {
      ctx.tiedAlters.set(tieKey, desiredAlter);
    } else if (isTieStop) {
      ctx.tiedAlters.delete(tieKey);
    }
  }
}

/**
 * Normalizes MusicXML accidentals for raw homr outputs (e.g., Solo Software) without altering
 * clefs, transpositions, or part names:
 * - Fixes homr's <pitch> child order (<step>, <alter>, <octave>)
 * - Preserves all homr-detected accidentals (#, b, ##, bb, and explicit naturals <alter>0</alter>)
 * - Applies key-signature alterations when unmarked notes omit <alter>
 * - Propagates in-measure accidentals until the barline and respects cross-barline ties
 * - Emits standards-compliant MusicXML 3.1 <accidental> elements for notation apps
 */
export function normalizeMusicXmlAccidentals(rawXml: string): string {
  const doc = parseXmlDocument(rawXml);
  if (!doc) return rawXml;

  const root = doc.documentElement;
  if (!root || root.tagName !== 'score-partwise') {
    return rawXml;
  }

  const parts = getDirectChildrenByTag(root, 'part');
  for (const partEl of parts) {
    const measures = getDirectChildrenByTag(partEl, 'measure');
    if (measures.length === 0) continue;

    // Detect opening key signature for this part
    const m1AttrEl = getFirstDirectChild(measures[0], 'attributes');
    const m1KeyEl = m1AttrEl ? getFirstDirectChild(m1AttrEl, 'key') : null;
    const m1FifthsRaw = m1KeyEl?.querySelector('fifths')?.textContent?.trim();
    const initialFifths =
      m1FifthsRaw !== undefined && m1FifthsRaw !== '' && Number.isFinite(parseInt(m1FifthsRaw, 10))
        ? parseInt(m1FifthsRaw, 10)
        : 0;

    let activeKeyMap = getKeySignatureAlterMap(initialFifths);
    const homrBakedKeySig = detectHomrBakedKeySignature(measures, activeKeyMap);
    const tiedAlters = new Map<string, number>();

    for (let mIdx = 0; mIdx < measures.length; mIdx++) {
      const m = measures[mIdx];
      if (mIdx > 0) {
        const subAttrEl = getFirstDirectChild(m, 'attributes');
        const subKey = subAttrEl ? getFirstDirectChild(subAttrEl, 'key') : null;
        const subFifthsRaw = subKey?.querySelector('fifths')?.textContent?.trim();
        if (subFifthsRaw !== undefined && subFifthsRaw !== '') {
          const parsed = parseInt(subFifthsRaw, 10);
          if (Number.isFinite(parsed)) {
            activeKeyMap = getKeySignatureAlterMap(parsed);
          }
        }
      }

      reconcileMeasurePitchesAndAccidentals(doc, m, {
        activeShift: 0,
        activeKeyMap,
        homrActiveKeyMap: activeKeyMap,
        keyWasMisread: false,
        homrBakedKeySig,
        tiedAlters,
      });
    }
  }

  return serializeMusicXmlDocument(doc);
}

function computeWholeMeasureDuration(
  divisions: number,
  beats: number,
  beatType: number
): number {
  const safeDiv = Math.max(1, divisions);
  const safeBeats = Math.max(1, beats);
  const safeBeatType = Math.max(1, beatType);
  return Math.max(1, Math.round((safeDiv * 4 * safeBeats) / safeBeatType));
}

function createWholeMeasureRestElement(
  doc: Document,
  measureNumber: number,
  duration: number
): Element {
  const measureEl = doc.createElement('measure');
  measureEl.setAttribute('number', String(measureNumber));

  const noteEl = doc.createElement('note');
  const restEl = doc.createElement('rest');
  restEl.setAttribute('measure', 'yes');
  noteEl.appendChild(restEl);
  noteEl.appendChild(createTextEl(doc, 'duration', String(duration)));
  noteEl.appendChild(createTextEl(doc, 'voice', '1'));
  measureEl.appendChild(noteEl);

  return measureEl;
}

/**
 * Merges multiple transcribed instrument parts into one synchronized, standards-compliant
 * multi-part orchestral MusicXML 3.1 file with section brackets, verified transpositions,
 * and padded trailing measure rests so all parts share identical measure counts.
 */
export function mergePartMusicXmlsToFullScore(
  entries: FullScorePartEntry[],
  scoreMeta: FullScoreMetadata
): FullScoreMergeResult {
  const sorted = [...entries].sort((a, b) => a.part.staveIndex - b.part.staveIndex);

  const parser = new DOMParser();
  const outDoc = parser.parseFromString(
    '<score-partwise version="3.1"></score-partwise>',
    'application/xml'
  );
  const root = outDoc.documentElement;

  // <work>
  const workEl = outDoc.createElement('work');
  workEl.appendChild(createTextEl(outDoc, 'work-title', scoreMeta.title || 'Orchestral Score'));
  root.appendChild(workEl);

  // <identification>
  const identEl = outDoc.createElement('identification');
  if (scoreMeta.composer) {
    const creatorEl = createTextEl(outDoc, 'creator', scoreMeta.composer);
    creatorEl.setAttribute('type', 'composer');
    identEl.appendChild(creatorEl);
  }
  const encEl = outDoc.createElement('encoding');
  encEl.appendChild(createTextEl(outDoc, 'software', 'Partitura'));
  identEl.appendChild(encEl);
  root.appendChild(identEl);

  // Prepare each part after ensuring single-part post-processing is applied
  interface PreparedPart {
    partId: string;
    meta: PartXmlMetadata;
    measures: Element[];
    lastDivisions: number;
    lastBeats: number;
    lastBeatType: number;
    scorePartEl: Element;
  }

  const prepared: PreparedPart[] = [];
  let maxMeasures = 0;

  for (let i = 0; i < sorted.length; i++) {
    const item = sorted[i];
    const partId = `P${i + 1}`;

    const normalizedXml = postProcessPartMusicXml(item.musicxml, {
      ...item.part,
      concertFifths: scoreMeta.concertFifths,
      scoreTitle: scoreMeta.title,
      composer: scoreMeta.composer,
      timeSignature: scoreMeta.timeSignature,
    });

    const pDoc = parseXmlDocument(normalizedXml);
    if (!pDoc) continue;

    const srcPart = pDoc.querySelector('part');
    if (!srcPart) continue;

    const srcMeasures = getDirectChildrenByTag(srcPart, 'measure');
    if (srcMeasures.length > maxMeasures) {
      maxMeasures = srcMeasures.length;
    }

    // Track last active divisions & time signature for trailing measure-rest padding
    let lastDivisions = 4;
    let lastBeats = 4;
    let lastBeatType = 4;
    const defaultTs = parseTimeSignatureString(scoreMeta.timeSignature);
    if (defaultTs) {
      lastBeats = parseInt(defaultTs.beats, 10) || 4;
      lastBeatType = parseInt(defaultTs.beatType, 10) || 4;
    }

    for (const m of srcMeasures) {
      const divRaw = parseInt(m.querySelector('attributes > divisions')?.textContent?.trim() || '', 10);
      if (Number.isFinite(divRaw) && divRaw > 0) lastDivisions = divRaw;
      const bRaw = parseInt(m.querySelector('attributes > time > beats')?.textContent?.trim() || '', 10);
      const btRaw = parseInt(
        m.querySelector('attributes > time > beat-type')?.textContent?.trim() || '',
        10
      );
      if (Number.isFinite(bRaw) && bRaw > 0 && Number.isFinite(btRaw) && btRaw > 0) {
        lastBeats = bRaw;
        lastBeatType = btRaw;
      }
    }

    // Build clean <score-part> entry with unique partId & MIDI channel (skipping channel 10 for pitched)
    const transInfo = getInstrumentTranspositionInfo(item.part);
    const midiInfo = inferMidiProgram(item.part.name, item.part.section);
    const isUnpitchedPart = Boolean(transInfo.isUnpitched || midiInfo.unpitched);
    const channelNum = isUnpitchedPart
      ? 10
      : ((i % 15) + 1 >= 10 ? (i % 15) + 2 : (i % 15) + 1);
    const instId = `${partId}-I1`;

    const scorePartEl = outDoc.createElement('score-part');
    scorePartEl.setAttribute('id', partId);
    scorePartEl.appendChild(createTextEl(outDoc, 'part-name', item.part.name || `Part ${i + 1}`));
    if (item.part.shortName) {
      scorePartEl.appendChild(createTextEl(outDoc, 'part-abbreviation', item.part.shortName));
    }

    if (isUnpitchedPart) {
      const activePercPreset = getPercussionPresetById(
        inferPercussionPresetId({
          name: item.part.name,
          shortName: item.part.shortName,
          section: item.part.section,
          percussionPreset: item.part.percussionPreset,
        })
      );
      populateUnpitchedScorePartInstruments(outDoc, scorePartEl, partId, activePercPreset);
    } else {
      const scoreInstEl = outDoc.createElement('score-instrument');
      scoreInstEl.setAttribute('id', instId);
      scoreInstEl.appendChild(createTextEl(outDoc, 'instrument-name', item.part.name || `Part ${i + 1}`));
      scorePartEl.appendChild(scoreInstEl);

      const midiInstEl = outDoc.createElement('midi-instrument');
      midiInstEl.setAttribute('id', instId);
      midiInstEl.appendChild(createTextEl(outDoc, 'midi-channel', String(channelNum)));
      midiInstEl.appendChild(createTextEl(outDoc, 'midi-program', String(midiInfo.program)));
      scorePartEl.appendChild(midiInstEl);
    }

    prepared.push({
      partId,
      meta: item.part,
      measures: srcMeasures,
      lastDivisions,
      lastBeats,
      lastBeatType,
      scorePartEl,
    });
  }

  // Build <part-list> with orchestral family <part-group> brackets
  const partListEl = outDoc.createElement('part-list');
  let groupNumber = 0;
  let idx = 0;

  while (idx < prepared.length) {
    const sec = prepared[idx].meta.section || 'Other';
    let endIdx = idx;
    while (endIdx + 1 < prepared.length && (prepared[endIdx + 1].meta.section || 'Other') === sec) {
      endIdx++;
    }

    const spanCount = endIdx - idx + 1;
    const useGroup = spanCount >= 2 && sec !== 'Other';

    if (useGroup) {
      groupNumber++;
      const startGroup = outDoc.createElement('part-group');
      startGroup.setAttribute('type', 'start');
      startGroup.setAttribute('number', String(groupNumber));
      startGroup.appendChild(
        createTextEl(outDoc, 'group-symbol', sec === 'Keyboards' ? 'brace' : 'bracket')
      );
      startGroup.appendChild(createTextEl(outDoc, 'group-barline', 'yes'));
      partListEl.appendChild(startGroup);
    }

    for (let k = idx; k <= endIdx; k++) {
      partListEl.appendChild(prepared[k].scorePartEl);
    }

    if (useGroup) {
      const stopGroup = outDoc.createElement('part-group');
      stopGroup.setAttribute('type', 'stop');
      stopGroup.setAttribute('number', String(groupNumber));
      partListEl.appendChild(stopGroup);
    }

    idx = endIdx + 1;
  }

  root.appendChild(partListEl);

  // Append synchronized <part> elements with equal measure counts
  let paddedPartsCount = 0;
  let totalNotes = 0;
  let totalRests = 0;

  for (const p of prepared) {
    const partEl = outDoc.createElement('part');
    partEl.setAttribute('id', p.partId);

    for (let mIdx = 0; mIdx < p.measures.length; mIdx++) {
      const imported = outDoc.importNode(p.measures[mIdx], true) as Element;
      imported.setAttribute('number', String(mIdx + 1));

      const noteEls = getDirectChildrenByTag(imported, 'note');
      for (const n of noteEls) {
        if (getFirstDirectChild(n, 'rest')) {
          totalRests++;
        } else {
          totalNotes++;
          const instEl = getFirstDirectChild(n, 'instrument');
          if (instEl) {
            const oldId = instEl.getAttribute('id') || '';
            const dashIdx = oldId.indexOf('-');
            if (dashIdx !== -1) {
              instEl.setAttribute('id', `${p.partId}${oldId.slice(dashIdx)}`);
            }
          }
        }
      }

      partEl.appendChild(imported);
    }

    if (p.measures.length < maxMeasures) {
      paddedPartsCount++;
      const wholeDur = computeWholeMeasureDuration(
        p.lastDivisions,
        p.lastBeats,
        p.lastBeatType
      );
      for (let mNum = p.measures.length + 1; mNum <= maxMeasures; mNum++) {
        partEl.appendChild(createWholeMeasureRestElement(outDoc, mNum, wholeDur));
        totalRests++;
      }
    }

    root.appendChild(partEl);
  }

  const safeTitle = (scoreMeta.title || 'full_score')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60) || 'full_score';

  return {
    musicxml: serializeMusicXmlDocument(outDoc),
    filename: `${safeTitle}_full_score.musicxml`,
    partCount: prepared.length,
    measureCount: maxMeasures,
    paddedPartsCount,
    totalNotes,
    totalRests,
  };
}
