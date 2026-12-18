/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Interactive text-to-MusicXML measure editor.
 * Allows users to edit the human-readable note/pitch/duration tokens for any measure
 * (e.g. `C4(q) F#4(16) Bb4(8.) rest(h) C4(q)+E4+G4`) and writes valid MusicXML back
 * into the score DOM while preserving attributes, directions, and barlines.
 */

import {
  getPercussionPresetById,
  inferPercussionPresetId,
  PercussionVoiceSpec,
  resolvePercussionTokenAlias,
  resolvePercussionVoiceForCoordinate,
} from './percussionDrumMaps';

export interface ParsedPitch {
  step: 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G';
  alter: number; // -2, -1, 0, 1, 2
  octave: number;
  percussionVoice?: PercussionVoiceSpec;
}

export interface ParsedMeasureEvent {
  isRest: boolean;
  isWholeMeasureRest: boolean;
  pitches: ParsedPitch[];
  xmlType: 'whole' | 'half' | 'quarter' | 'eighth' | '16th' | '32nd' | '64th' | null;
  dots: number; // 0, 1, or 2
  /** Duration measured in quarter notes (e.g. quarter=1, 16th=0.25, dotted eighth=0.75). Null for whole-measure rest. */
  quarterLength: number | null;
}

const DURATION_MAP: Record<
  string,
  { xmlType: NonNullable<ParsedMeasureEvent['xmlType']>; quarterLength: number }
> = {
  w: { xmlType: 'whole', quarterLength: 4 },
  whole: { xmlType: 'whole', quarterLength: 4 },
  '1': { xmlType: 'whole', quarterLength: 4 },
  '1/1': { xmlType: 'whole', quarterLength: 4 },
  h: { xmlType: 'half', quarterLength: 2 },
  half: { xmlType: 'half', quarterLength: 2 },
  '2': { xmlType: 'half', quarterLength: 2 },
  '1/2': { xmlType: 'half', quarterLength: 2 },
  q: { xmlType: 'quarter', quarterLength: 1 },
  quarter: { xmlType: 'quarter', quarterLength: 1 },
  '4': { xmlType: 'quarter', quarterLength: 1 },
  '1/4': { xmlType: 'quarter', quarterLength: 1 },
  '8': { xmlType: 'eighth', quarterLength: 0.5 },
  '8th': { xmlType: 'eighth', quarterLength: 0.5 },
  e: { xmlType: 'eighth', quarterLength: 0.5 },
  eighth: { xmlType: 'eighth', quarterLength: 0.5 },
  '1/8': { xmlType: 'eighth', quarterLength: 0.5 },
  '16': { xmlType: '16th', quarterLength: 0.25 },
  '16th': { xmlType: '16th', quarterLength: 0.25 },
  s: { xmlType: '16th', quarterLength: 0.25 },
  '1/16': { xmlType: '16th', quarterLength: 0.25 },
  '32': { xmlType: '32nd', quarterLength: 0.125 },
  '32nd': { xmlType: '32nd', quarterLength: 0.125 },
  '1/32': { xmlType: '32nd', quarterLength: 0.125 },
  '64': { xmlType: '64th', quarterLength: 0.0625 },
  '64th': { xmlType: '64th', quarterLength: 0.0625 },
  '1/64': { xmlType: '64th', quarterLength: 0.0625 },
};

function parseDurationSpec(raw: string): {
  xmlType: NonNullable<ParsedMeasureEvent['xmlType']>;
  dots: number;
  quarterLength: number;
} | null {
  let clean = raw.trim().toLowerCase();
  if (!clean) return null;

  let dots = 0;
  while (clean.endsWith('.') && dots < 2) {
    dots++;
    clean = clean.slice(0, -1);
  }

  const base = DURATION_MAP[clean];
  if (!base) return null;

  const mult = dots === 2 ? 1.75 : dots === 1 ? 1.5 : 1;
  return {
    xmlType: base.xmlType,
    dots,
    quarterLength: base.quarterLength * mult,
  };
}

function parsePitchSpec(raw: string, percussionPresetId?: string | null): ParsedPitch | null {
  const trimmed = raw.trim();
  const match = /^([A-Ga-g])(##|𝄪|bb|𝄫|#|♯|b|♭|n|♮)?(\d)$/.exec(trimmed);
  if (match) {
    const step = match[1].toUpperCase() as ParsedPitch['step'];
    const acc = match[2] || '';
    const octave = parseInt(match[3], 10);
    if (Number.isFinite(octave) && octave >= 0 && octave <= 9) {
      let alter = 0;
      if (acc === '#' || acc === '♯') alter = 1;
      else if (acc === 'b' || acc === '♭') alter = -1;
      else if (acc === '##' || acc === '𝄪') alter = 2;
      else if (acc === 'bb' || acc === '𝄫') alter = -2;
      return { step, alter, octave };
    }
  }

  // Also accept MuseScore drum short codes & aliases (e.g., Snare, Kick, BD, Crash, Tri, Tenor1, Bass2)
  const drumVoice = resolvePercussionTokenAlias(trimmed, percussionPresetId);
  if (drumVoice) {
    return {
      step: drumVoice.displayStep,
      alter: 0,
      octave: drumVoice.displayOctave,
      percussionVoice: drumVoice,
    };
  }

  return null;
}

export function parseMeasureTextTokens(
  text: string,
  percussionPresetId?: string | null
): { ok: true; events: ParsedMeasureEvent[] } | { ok: false; error: string } {
  const rawTokens = text
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);

  if (rawTokens.length === 0) {
    return {
      ok: true,
      events: [
        {
          isRest: true,
          isWholeMeasureRest: true,
          pitches: [],
          xmlType: null,
          dots: 0,
          quarterLength: null,
        },
      ],
    };
  }

  const events: ParsedMeasureEvent[] = [];

  for (const token of rawTokens) {
    // 1. Rest forms: `rest`, `R`, `rest(q)`, `R(1/8.)`, `rest(h)`
    const restMatch = /^(?:rest|r)(?:\(([^)]*)\))?$/i.exec(token);
    if (restMatch) {
      const durArg = restMatch[1]?.trim() || '';
      if (!durArg || durArg.toLowerCase() === 'measure' || durArg.toLowerCase() === 'm') {
        events.push({
          isRest: true,
          isWholeMeasureRest: true,
          pitches: [],
          xmlType: null,
          dots: 0,
          quarterLength: null,
        });
        continue;
      }
      const dur = parseDurationSpec(durArg);
      if (!dur) {
        return {
          ok: false,
          error: `Unrecognized rest duration in "${token}". Use w, h, q, 8, 16, 32, or 1/4, 1/16, etc.`,
        };
      }
      events.push({
        isRest: true,
        isWholeMeasureRest: false,
        pitches: [],
        xmlType: dur.xmlType,
        dots: dur.dots,
        quarterLength: dur.quarterLength,
      });
      continue;
    }

    // 2. Bracketed chord form: `[C4+E4+G4](q)` or `[Snare+Kick](q)`
    const bracketChord = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
    if (bracketChord) {
      const pitchParts = bracketChord[1].split('+');
      const pitches: ParsedPitch[] = [];
      for (const pp of pitchParts) {
        const parsed = parsePitchSpec(pp, percussionPresetId);
        if (!parsed) {
          return {
            ok: false,
            error: `Invalid note or drum "${pp}" inside chord "${token}". Expected e.g. C4, F#4, Snare, Kick, Crash.`,
          };
        }
        pitches.push(parsed);
      }
      const dur = parseDurationSpec(bracketChord[2]);
      if (!dur) {
        return {
          ok: false,
          error: `Unrecognized duration "${bracketChord[2]}" in "${token}".`,
        };
      }
      events.push({
        isRest: false,
        isWholeMeasureRest: false,
        pitches,
        xmlType: dur.xmlType,
        dots: dur.dots,
        quarterLength: dur.quarterLength,
      });
      continue;
    }

    // 3. Summary & standard note/chord form: `C4(q)`, `Snare(16)`, `Kick(8)+HH`, or `C4` (defaults to q)
    const parts = token.split('+');
    const firstPart = parts[0];
    const firstMatch = /^([^(]+?)(?:\(([^)]+)\))?$/.exec(firstPart);
    if (!firstMatch) {
      return {
        ok: false,
        error: `Could not parse "${token}". Example format: C4(q) F#4(16) Snare(q) Kick(8) rest(h)`,
      };
    }

    const firstPitch = parsePitchSpec(firstMatch[1], percussionPresetId);
    if (!firstPitch) {
      return {
        ok: false,
        error: `Invalid pitch or drum "${firstMatch[1]}" in "${token}". Use e.g. C4, F#4, Snare, Kick, Crash, Tenor1, Bass2, or rest(q).`,
      };
    }

    const durSpec = firstMatch[2] ? parseDurationSpec(firstMatch[2]) : parseDurationSpec('q');
    if (!durSpec) {
      return {
        ok: false,
        error: `Unrecognized duration "${firstMatch[2]}" in "${token}". Use w, h, q, 8, 16, 32, 64 (add . for dotted).`,
      };
    }

    const pitches: ParsedPitch[] = [firstPitch];
    for (let k = 1; k < parts.length; k++) {
      const cleanedChordPitch = parts[k].replace(/\([^)]*\)$/, '');
      const extraPitch = parsePitchSpec(cleanedChordPitch, percussionPresetId);
      if (!extraPitch) {
        return {
          ok: false,
          error: `Invalid chord note or drum "${parts[k]}" in "${token}".`,
        };
      }
      pitches.push(extraPitch);
    }

    events.push({
      isRest: false,
      isWholeMeasureRest: false,
      pitches,
      xmlType: durSpec.xmlType,
      dots: durSpec.dots,
      quarterLength: durSpec.quarterLength,
    });
  }

  return { ok: true, events };
}

export function previewMeasureTextBeats(
  text: string,
  timeSignature: string,
  percussionPresetId?: string | null
): { valid: boolean; actualBeats: number; expectedBeats: number; error?: string } {
  const [bStr, btStr] = (timeSignature || '4/4').split('/');
  const beats = Math.max(1, parseInt(bStr || '4', 10) || 4);
  const beatType = Math.max(1, parseInt(btStr || '4', 10) || 4);
  const fullBarQuarterLen = (4 * beats) / beatType;

  const parsed = parseMeasureTextTokens(text, percussionPresetId);
  if (!parsed.ok) {
    return { valid: false, actualBeats: 0, expectedBeats: beats, error: parsed.error };
  }

  let totalQuarters = 0;
  for (const ev of parsed.events) {
    totalQuarters += ev.quarterLength !== null ? ev.quarterLength : fullBarQuarterLen;
  }
  const actualBeats = totalQuarters * (beatType / 4);
  return { valid: true, actualBeats, expectedBeats: beats };
}

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x || 1;
}

function lcm(a: number, b: number): number {
  return Math.min(960, Math.round((a / gcd(a, b)) * b));
}

function requiredDivisionsForQuarterLength(qLen: number): number {
  // Handle up to double-dotted 64th notes (denominator 64)
  for (const div of [1, 2, 4, 8, 16, 32, 64]) {
    const val = qLen * div;
    if (Math.abs(val - Math.round(val)) < 1e-4) {
      return div;
    }
  }
  return 64;
}

export function applyMeasureTextEdit(
  xmlText: string,
  measureNumber: string,
  editedText: string,
  partIndex: number = 0,
  percussionPresetOverride?: string | null
): { ok: true; xml: string } | { ok: false; error: string } {
  const parsed = parseMeasureTextTokens(editedText, percussionPresetOverride);
  if (!parsed.ok) {
    return { ok: false, error: parsed.error };
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText, 'application/xml');
  if (doc.querySelector('parsererror')) {
    return { ok: false, error: 'Existing MusicXML could not be parsed.' };
  }

  const parts = Array.from(doc.querySelectorAll('part'));
  const part = parts[Math.max(0, Math.min(Math.max(0, parts.length - 1), partIndex))];
  if (!part) {
    return { ok: false, error: 'No <part> found in MusicXML.' };
  }

  const partId = part.getAttribute('id') || 'P1';
  const scorePart = Array.from(doc.querySelectorAll('part-list > score-part')).find(
    (sp) => sp.getAttribute('id') === partId
  );
  const partName = scorePart?.querySelector('part-name')?.textContent?.trim() || '';
  const isUnpitchedPart =
    part.querySelector('clef > sign')?.textContent?.trim().toLowerCase() === 'percussion' ||
    Boolean(part.querySelector('unpitched')) ||
    Boolean(scorePart?.querySelector('midi-unpitched')) ||
    scorePart?.querySelector('midi-channel')?.textContent?.trim() === '10';

  const activePercPreset = isUnpitchedPart
    ? getPercussionPresetById(
        inferPercussionPresetId({
          name: partName,
          percussionPreset: percussionPresetOverride || undefined,
        })
      )
    : null;

  const measures = Array.from(part.querySelectorAll('measure'));
  const targetIdx = measures.findIndex(
    (m, i) => (m.getAttribute('number') || String(i + 1)) === measureNumber
  );
  if (targetIdx === -1) {
    return { ok: false, error: `Measure ${measureNumber} was not found.` };
  }

  // Track active divisions, key signature, & time signature up to targetIdx
  let partDivisions = 4;
  let activeBeats = 4;
  let activeBeatType = 4;
  let activeFifths = 0;

  const firstDivEl = part.querySelector('measure > attributes > divisions');
  if (firstDivEl?.textContent) {
    const d = parseInt(firstDivEl.textContent.trim(), 10);
    if (Number.isFinite(d) && d > 0) partDivisions = d;
  }

  for (let i = 0; i <= targetIdx; i++) {
    const m = measures[i];
    const b = m.querySelector('attributes > time > beats')?.textContent?.trim();
    const bt = m.querySelector('attributes > time > beat-type')?.textContent?.trim();
    if (b && bt) {
      const pb = parseInt(b, 10);
      const pbt = parseInt(bt, 10);
      if (Number.isFinite(pb) && pb > 0 && Number.isFinite(pbt) && pbt > 0) {
        activeBeats = pb;
        activeBeatType = pbt;
      }
    }
    const fRaw = m.querySelector('attributes > key > fifths')?.textContent?.trim();
    if (fRaw !== undefined && fRaw !== '') {
      const pf = parseInt(fRaw, 10);
      if (Number.isFinite(pf)) {
        activeFifths = Math.max(-7, Math.min(7, pf));
      }
    }
  }

  // Compute minimum divisions needed for all edited events
  let neededDiv = partDivisions;
  const fullBarQuarterLen = (4 * activeBeats) / activeBeatType;
  for (const ev of parsed.events) {
    const qLen = ev.quarterLength !== null ? ev.quarterLength : fullBarQuarterLen;
    neededDiv = lcm(neededDiv, requiredDivisionsForQuarterLength(qLen));
  }

  // If divisions increased, rescale all existing <duration> and <divisions> in the part first
  if (neededDiv !== partDivisions) {
    const factor = neededDiv / partDivisions;
    for (const divEl of Array.from(part.querySelectorAll('attributes > divisions'))) {
      divEl.textContent = String(neededDiv);
    }
    for (const durEl of Array.from(part.querySelectorAll('duration'))) {
      const v = parseInt(durEl.textContent?.trim() || '0', 10);
      if (Number.isFinite(v) && v > 0) {
        durEl.textContent = String(Math.max(1, Math.round(v * factor)));
      }
    }
    partDivisions = neededDiv;
  }

  const targetMeasure = measures[targetIdx];

  // Preserve non-note structural elements (attributes, directions, barlines, print, etc.)
  const trailingBarlines: Element[] = [];
  for (const child of Array.from(targetMeasure.children)) {
    const tag = child.tagName.toLowerCase();
    if (tag === 'note' || tag === 'backup' || tag === 'forward') {
      targetMeasure.removeChild(child);
    } else if (tag === 'barline') {
      trailingBarlines.push(child);
      targetMeasure.removeChild(child);
    }
  }

  const createEl = (name: string, text?: string): Element => {
    const el = doc.createElement(name);
    if (text !== undefined) el.textContent = text;
    return el;
  };

  const fullBarDuration = Math.max(1, Math.round(fullBarQuarterLen * partDivisions));
  const sharpOrder = ['F', 'C', 'G', 'D', 'A', 'E', 'B'];
  const flatOrder = ['B', 'E', 'A', 'D', 'G', 'C', 'F'];
  const activeKeyMap: Record<string, number> = { C: 0, D: 0, E: 0, F: 0, G: 0, A: 0, B: 0 };
  if (activeFifths > 0) {
    for (let k = 0; k < activeFifths; k++) activeKeyMap[sharpOrder[k]] = 1;
  } else if (activeFifths < 0) {
    for (let k = 0; k < -activeFifths; k++) activeKeyMap[flatOrder[k]] = -1;
  }
  const alterToAcc: Record<number, string> = {
    2: 'double-sharp',
    1: 'sharp',
    0: 'natural',
    [-1]: 'flat',
    [-2]: 'flat-flat',
  };
  const printedState = new Map<string, number>();

  for (const ev of parsed.events) {
    const durTicks =
      ev.quarterLength !== null
        ? Math.max(1, Math.round(ev.quarterLength * partDivisions))
        : fullBarDuration;

    if (ev.isRest) {
      const noteEl = createEl('note');
      const restEl = createEl('rest');
      if (ev.isWholeMeasureRest) {
        restEl.setAttribute('measure', 'yes');
      }
      noteEl.appendChild(restEl);
      noteEl.appendChild(createEl('duration', String(durTicks)));
      noteEl.appendChild(createEl('voice', '1'));
      if (ev.xmlType && !ev.isWholeMeasureRest) {
        noteEl.appendChild(createEl('type', ev.xmlType));
        for (let d = 0; d < ev.dots; d++) {
          noteEl.appendChild(createEl('dot'));
        }
      }
      targetMeasure.appendChild(noteEl);
      continue;
    }

    ev.pitches.forEach((p, idx) => {
      const noteEl = createEl('note');
      if (idx > 0) {
        noteEl.appendChild(createEl('chord'));
      }

      if (isUnpitchedPart && activePercPreset) {
        const resolvedVoice =
          p.percussionVoice ||
          resolvePercussionVoiceForCoordinate(activePercPreset, p.step, p.octave).voice;

        const unpitchedEl = createEl('unpitched');
        unpitchedEl.appendChild(createEl('display-step', resolvedVoice.displayStep));
        unpitchedEl.appendChild(createEl('display-octave', String(resolvedVoice.displayOctave)));
        noteEl.appendChild(unpitchedEl);

        noteEl.appendChild(createEl('duration', String(durTicks)));
        const instEl = createEl('instrument');
        instEl.setAttribute('id', `${partId}-${resolvedVoice.voiceKey}`);
        noteEl.appendChild(instEl);
        noteEl.appendChild(createEl('voice', '1'));
        if (ev.xmlType) {
          noteEl.appendChild(createEl('type', ev.xmlType));
        }
        for (let d = 0; d < ev.dots; d++) {
          noteEl.appendChild(createEl('dot'));
        }
        if (resolvedVoice.notehead !== 'normal') {
          noteEl.appendChild(createEl('notehead', resolvedVoice.notehead));
        }
        targetMeasure.appendChild(noteEl);
        return;
      }

      const pitchEl = createEl('pitch');
      pitchEl.appendChild(createEl('step', p.step));
      if (p.alter !== 0) {
        pitchEl.appendChild(createEl('alter', String(p.alter)));
      }
      pitchEl.appendChild(createEl('octave', String(p.octave)));
      noteEl.appendChild(pitchEl);
      noteEl.appendChild(createEl('duration', String(durTicks)));
      noteEl.appendChild(createEl('voice', '1'));
      if (ev.xmlType) {
        noteEl.appendChild(createEl('type', ev.xmlType));
      }
      for (let d = 0; d < ev.dots; d++) {
        noteEl.appendChild(createEl('dot'));
      }
      const pitchKey = `${p.step}:${p.octave}`;
      const prevPrinted = printedState.has(pitchKey)
        ? printedState.get(pitchKey)!
        : (activeKeyMap[p.step] ?? 0);
      if (p.alter !== prevPrinted) {
        const accName = alterToAcc[p.alter];
        if (accName) {
          noteEl.appendChild(createEl('accidental', accName));
        }
        printedState.set(pitchKey, p.alter);
      }
      targetMeasure.appendChild(noteEl);
    });
  }

  for (const bl of trailingBarlines) {
    targetMeasure.appendChild(bl);
  }

  const serializer = new XMLSerializer();
  let serialized = serializer.serializeToString(doc);
  if (!serialized.startsWith('<?xml')) {
    serialized = `<?xml version="1.0" encoding="UTF-8"?>\n${serialized}`;
  }

  return { ok: true, xml: serialized };
}
