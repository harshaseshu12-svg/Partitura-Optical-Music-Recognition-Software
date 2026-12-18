/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Standard MuseScore 5-Line Percussion Readout Presets & Staff-Position Projections:
 * - Mixed Percussion (Orchestral / Concert Battery)
 * - Standard Drumset (PAS / MuseScore 5-line Drum Kit)
 * - Marching Percussion (Muse Drumline / MDL: Marching Snare, Marching Tenors/Quads,
 *   Marching Bass Drums 5-drum split, Marching Cymbals)
 * - Single-Instrument Concert Percussion (Concert Snare, Concert Bass Drum, Cymbals, Triangle, Tambourine)
 *
 * Also handles projecting raw homr <pitch> coordinates (which may have been misread under
 * treble, bass, alto, or tenor clef) back to their physical 5-line staff index (0 = Line 1 .. 8 = Line 5)
 * and onto canonical MusicXML percussion-clef coordinates (E4 = Line 1, F4 = Space 1, C5 = Space 3, F5 = Line 5).
 */

export type PercussionPresetId =
  | 'mixed-percussion'
  | 'drumset'
  | 'marching-snare'
  | 'marching-tenors'
  | 'marching-basses'
  | 'marching-cymbals'
  | 'concert-snare'
  | 'concert-bass-drum'
  | 'concert-cymbals'
  | 'triangle'
  | 'tambourine';

export type PercussionNotehead = 'normal' | 'x' | 'diamond' | 'triangle' | 'slash';

export interface PercussionVoiceSpec {
  /** Unique suffix within the score-part, e.g. "I38" -> P1-I38 */
  voiceKey: string;
  /** Human-readable full instrument name for <score-instrument><instrument-name> */
  instrumentName: string;
  /** Concise token label used in the Measure Inspector & inline editor (e.g. "Snare", "Kick", "Crash", "Tenor1", "Bass2") */
  shortCode: string;
  /** Additional case-insensitive aliases accepted by the inline Measure Editor (e.g. ["sd", "sn", "snare"]) */
  aliases: string[];
  /** Canonical MusicXML <unpitched> display-step ('C'..'B') on a 5-line percussion clef */
  displayStep: 'C' | 'D' | 'E' | 'F' | 'G' | 'A' | 'B';
  /** Canonical MusicXML <unpitched> display-octave (e.g. 4 or 5) */
  displayOctave: number;
  /** Standard 0-based General MIDI Level 1 percussion key number (35..81). MusicXML <midi-unpitched> writes gmMidiPitch + 1. */
  gmMidiPitch: number;
  /** Visual notehead shape in MusicXML */
  notehead: PercussionNotehead;
  /** Default stem direction */
  stem?: 'up' | 'down';
}

export interface PercussionPresetDefinition {
  id: PercussionPresetId;
  label: string;
  category: 'Mixed & Concert' | 'Marching (MDL)' | 'Single Instrument';
  shortLegend: string;
  /** Ordered map of staff positions (keyed by `${displayStep}${displayOctave}`, e.g. "C5", "F4") */
  positions: Record<string, PercussionVoiceSpec>;
  /** Fallback voice when a note lands on an unmapped extreme ledger line */
  defaultVoice: PercussionVoiceSpec;
  /** If true, all recognized noteheads on a single-instrument staff optionally snap or resolve to this voice */
  pinToSinglePosition?: boolean;
}

const STEPS = ['C', 'D', 'E', 'F', 'G', 'A', 'B'] as const;

/**
 * Bottom line (Line 1) diatonic index (`octave * 7 + stepIndex`) for each clef that homr may emit.
 * In MusicXML, percussion clef shares treble-clef diatonic coordinates (Line 1 = E4 = 4*7 + 2 = 30).
 */
const CLEF_LINE1_DIATONIC: Record<'treble' | 'bass' | 'alto' | 'tenor' | 'percussion', number> = {
  treble: 4 * 7 + 2, // E4 = 30
  percussion: 4 * 7 + 2, // E4 = 30
  alto: 3 * 7 + 3, // F3 = 24
  tenor: 3 * 7 + 1, // D3 = 22
  bass: 2 * 7 + 4, // G2 = 18
};

export function diatonicToStepOctave(diatonic: number): {
  step: 'C' | 'D' | 'E' | 'F' | 'G' | 'A' | 'B';
  octave: number;
} {
  const clamped = Math.max(7, Math.min(62, Math.round(diatonic)));
  const octave = Math.floor(clamped / 7);
  const stepIdx = ((clamped % 7) + 7) % 7;
  return { step: STEPS[stepIdx], octave };
}

export function stepOctaveToDiatonic(step: string, octave: number): number {
  const idx = STEPS.indexOf(step.toUpperCase() as (typeof STEPS)[number]);
  const safeIdx = idx >= 0 ? idx : 0;
  return octave * 7 + safeIdx;
}

/**
 * Projects a raw homr `<pitch>` (`rawStep`, `rawOctave`) read under `homrClef` onto
 * canonical 5-line MusicXML percussion-clef coordinates (`<display-step>`, `<display-octave>`),
 * where Line 1 (bottom line) = E4, Space 1 = F4, Space 3 = C5, Line 5 (top line) = F5.
 */
export function projectHomrPitchToPercussionDisplay(
  rawStep: string,
  rawOctave: number,
  homrClef: 'treble' | 'bass' | 'alto' | 'tenor' | 'percussion' | null
): {
  displayStep: 'C' | 'D' | 'E' | 'F' | 'G' | 'A' | 'B';
  displayOctave: number;
  staffStepOffset: number; // 0 = Line 1 (E4), 1 = Space 1 (F4), 5 = Space 3 (C5), 8 = Line 5 (F5)
} {
  const effectiveClef = homrClef || 'treble';
  const rawDiatonic = stepOctaveToDiatonic(rawStep, rawOctave);
  const homrLine1 = CLEF_LINE1_DIATONIC[effectiveClef] ?? CLEF_LINE1_DIATONIC.treble;

  // Relative staff step from bottom line (0 = Line 1, 1 = Space 1, ..., 8 = Line 5)
  // Clamp extreme outlier detections to [-3, +11] (2 ledger lines below to 2 ledger lines above)
  const staffStepOffset = Math.max(-3, Math.min(11, rawDiatonic - homrLine1));
  const canonicalDiatonic = CLEF_LINE1_DIATONIC.percussion + staffStepOffset;
  const { step, octave } = diatonicToStepOctave(canonicalDiatonic);

  return {
    displayStep: step,
    displayOctave: octave,
    staffStepOffset,
  };
}

// -----------------------------------------------------------------------------
// Standard MuseScore Presets (Mixed Percussion, Drumset, Marching Percussion)
// -----------------------------------------------------------------------------

const MIXED_PERCUSSION_POSITIONS: Record<string, PercussionVoiceSpec> = {
  B5: {
    voiceKey: 'I81',
    instrumentName: 'Open Triangle',
    shortCode: 'Tri',
    aliases: ['tri', 'triangle'],
    displayStep: 'B',
    displayOctave: 5,
    gmMidiPitch: 81,
    notehead: 'triangle',
    stem: 'up',
  },
  A5: {
    voiceKey: 'I57',
    instrumentName: 'Crash Cymbal 2',
    shortCode: 'Crash2',
    aliases: ['crash2', 'cym2', 'cc2'],
    displayStep: 'A',
    displayOctave: 5,
    gmMidiPitch: 57,
    notehead: 'x',
    stem: 'up',
  },
  G5: {
    voiceKey: 'I49',
    instrumentName: 'Crash / Suspended Cymbal',
    shortCode: 'Crash',
    aliases: ['crash', 'cym', 'cymbal', 'sus', 'sc'],
    displayStep: 'G',
    displayOctave: 5,
    gmMidiPitch: 49,
    notehead: 'x',
    stem: 'up',
  },
  F5: {
    voiceKey: 'I81',
    instrumentName: 'Triangle',
    shortCode: 'Tri',
    aliases: ['tri', 'triangle', 'tr'],
    displayStep: 'F',
    displayOctave: 5,
    gmMidiPitch: 81,
    notehead: 'x',
    stem: 'up',
  },
  E5: {
    voiceKey: 'I54',
    instrumentName: 'Tambourine',
    shortCode: 'Tamb',
    aliases: ['tamb', 'tambourine', 'tb'],
    displayStep: 'E',
    displayOctave: 5,
    gmMidiPitch: 54,
    notehead: 'normal',
    stem: 'up',
  },
  D5: {
    voiceKey: 'I76',
    instrumentName: 'High Woodblock',
    shortCode: 'WBlk',
    aliases: ['wblk', 'woodblock', 'wb'],
    displayStep: 'D',
    displayOctave: 5,
    gmMidiPitch: 76,
    notehead: 'normal',
    stem: 'up',
  },
  C5: {
    voiceKey: 'I38',
    instrumentName: 'Concert Snare Drum',
    shortCode: 'Snare',
    aliases: ['snare', 'sd', 'sn'],
    displayStep: 'C',
    displayOctave: 5,
    gmMidiPitch: 38,
    notehead: 'normal',
    stem: 'up',
  },
  B4: {
    voiceKey: 'I47',
    instrumentName: 'Tenor Drum',
    shortCode: 'Tenor',
    aliases: ['tenor', 'td', 'tom2'],
    displayStep: 'B',
    displayOctave: 4,
    gmMidiPitch: 47,
    notehead: 'normal',
    stem: 'up',
  },
  A4: {
    voiceKey: 'I45',
    instrumentName: 'Field Drum / Low Tom',
    shortCode: 'Field',
    aliases: ['field', 'fd', 'tom3'],
    displayStep: 'A',
    displayOctave: 4,
    gmMidiPitch: 45,
    notehead: 'normal',
    stem: 'up',
  },
  G4: {
    voiceKey: 'I43',
    instrumentName: 'Low Concert Tom',
    shortCode: 'LowTom',
    aliases: ['lowtom', 'ftom', 'tom4'],
    displayStep: 'G',
    displayOctave: 4,
    gmMidiPitch: 43,
    notehead: 'normal',
    stem: 'down',
  },
  F4: {
    voiceKey: 'I36',
    instrumentName: 'Concert Bass Drum',
    shortCode: 'BD',
    aliases: ['bd', 'bassdrum', 'kick', 'bass'],
    displayStep: 'F',
    displayOctave: 4,
    gmMidiPitch: 36,
    notehead: 'normal',
    stem: 'down',
  },
  E4: {
    voiceKey: 'I35',
    instrumentName: 'Acoustic Bass Drum',
    shortCode: 'LowBD',
    aliases: ['lowbd', 'abd', 'bd2'],
    displayStep: 'E',
    displayOctave: 4,
    gmMidiPitch: 35,
    notehead: 'normal',
    stem: 'down',
  },
  D4: {
    voiceKey: 'I44',
    instrumentName: 'Pedal Hi-Hat / Tam-Tam',
    shortCode: 'PedHH',
    aliases: ['pedhh', 'tamtam', 'gong'],
    displayStep: 'D',
    displayOctave: 4,
    gmMidiPitch: 44,
    notehead: 'x',
    stem: 'down',
  },
};

const DRUMSET_POSITIONS: Record<string, PercussionVoiceSpec> = {
  B5: {
    voiceKey: 'I55',
    instrumentName: 'Splash Cymbal',
    shortCode: 'Splash',
    aliases: ['splash', 'sp'],
    displayStep: 'B',
    displayOctave: 5,
    gmMidiPitch: 55,
    notehead: 'x',
    stem: 'up',
  },
  A5: {
    voiceKey: 'I49',
    instrumentName: 'Crash Cymbal 1',
    shortCode: 'Crash',
    aliases: ['crash', 'cym', 'cc'],
    displayStep: 'A',
    displayOctave: 5,
    gmMidiPitch: 49,
    notehead: 'x',
    stem: 'up',
  },
  G5: {
    voiceKey: 'I42',
    instrumentName: 'Closed Hi-Hat',
    shortCode: 'HH',
    aliases: ['hh', 'hihat', 'chh'],
    displayStep: 'G',
    displayOctave: 5,
    gmMidiPitch: 42,
    notehead: 'x',
    stem: 'up',
  },
  F5: {
    voiceKey: 'I51',
    instrumentName: 'Ride Cymbal',
    shortCode: 'Ride',
    aliases: ['ride', 'rc'],
    displayStep: 'F',
    displayOctave: 5,
    gmMidiPitch: 51,
    notehead: 'x',
    stem: 'up',
  },
  E5: {
    voiceKey: 'I50',
    instrumentName: 'High Tom',
    shortCode: 'HiTom',
    aliases: ['hitom', 'ht', 'tom1'],
    displayStep: 'E',
    displayOctave: 5,
    gmMidiPitch: 50,
    notehead: 'normal',
    stem: 'up',
  },
  D5: {
    voiceKey: 'I48',
    instrumentName: 'High-Mid Tom',
    shortCode: 'MidTom',
    aliases: ['midtom', 'mt', 'tom2'],
    displayStep: 'D',
    displayOctave: 5,
    gmMidiPitch: 48,
    notehead: 'normal',
    stem: 'up',
  },
  C5: {
    voiceKey: 'I38',
    instrumentName: 'Acoustic Snare',
    shortCode: 'Snare',
    aliases: ['snare', 'sd', 'sn'],
    displayStep: 'C',
    displayOctave: 5,
    gmMidiPitch: 38,
    notehead: 'normal',
    stem: 'up',
  },
  B4: {
    voiceKey: 'I47',
    instrumentName: 'Low-Mid Tom',
    shortCode: 'LowTom',
    aliases: ['lowtom', 'lt', 'tom3'],
    displayStep: 'B',
    displayOctave: 4,
    gmMidiPitch: 47,
    notehead: 'normal',
    stem: 'up',
  },
  A4: {
    voiceKey: 'I43',
    instrumentName: 'High Floor Tom',
    shortCode: 'FlrTom',
    aliases: ['flrtom', 'ft', 'floortom'],
    displayStep: 'A',
    displayOctave: 4,
    gmMidiPitch: 43,
    notehead: 'normal',
    stem: 'up',
  },
  G4: {
    voiceKey: 'I41',
    instrumentName: 'Low Floor Tom',
    shortCode: 'LowFlr',
    aliases: ['lowflr', 'lft'],
    displayStep: 'G',
    displayOctave: 4,
    gmMidiPitch: 41,
    notehead: 'normal',
    stem: 'down',
  },
  F4: {
    voiceKey: 'I36',
    instrumentName: 'Bass Drum 1',
    shortCode: 'Kick',
    aliases: ['kick', 'bd', 'bassdrum'],
    displayStep: 'F',
    displayOctave: 4,
    gmMidiPitch: 36,
    notehead: 'normal',
    stem: 'down',
  },
  E4: {
    voiceKey: 'I35',
    instrumentName: 'Acoustic Bass Drum',
    shortCode: 'Kick2',
    aliases: ['kick2', 'abd'],
    displayStep: 'E',
    displayOctave: 4,
    gmMidiPitch: 35,
    notehead: 'normal',
    stem: 'down',
  },
  D4: {
    voiceKey: 'I44',
    instrumentName: 'Pedal Hi-Hat',
    shortCode: 'PedHH',
    aliases: ['pedhh', 'phh'],
    displayStep: 'D',
    displayOctave: 4,
    gmMidiPitch: 44,
    notehead: 'x',
    stem: 'down',
  },
};

const MARCHING_SNARE_POSITIONS: Record<string, PercussionVoiceSpec> = {
  A5: {
    voiceKey: 'I37',
    instrumentName: 'Stick Click',
    shortCode: 'Stick',
    aliases: ['stick', 'click', 'sc'],
    displayStep: 'A',
    displayOctave: 5,
    gmMidiPitch: 37,
    notehead: 'x',
    stem: 'up',
  },
  G5: {
    voiceKey: 'I37',
    instrumentName: 'Rim Click',
    shortCode: 'Rim',
    aliases: ['rim', 'rc'],
    displayStep: 'G',
    displayOctave: 5,
    gmMidiPitch: 37,
    notehead: 'x',
    stem: 'up',
  },
  F5: {
    voiceKey: 'I40',
    instrumentName: 'Marching Snare Rimshot',
    shortCode: 'Shot',
    aliases: ['shot', 'rimshot', 'rs'],
    displayStep: 'F',
    displayOctave: 5,
    gmMidiPitch: 40,
    notehead: 'x',
    stem: 'up',
  },
  E5: {
    voiceKey: 'I40',
    instrumentName: 'Marching Snare Ping Shot',
    shortCode: 'Ping',
    aliases: ['ping', 'ps'],
    displayStep: 'E',
    displayOctave: 5,
    gmMidiPitch: 40,
    notehead: 'normal',
    stem: 'up',
  },
  D5: {
    voiceKey: 'I38',
    instrumentName: 'Marching Snare Edge',
    shortCode: 'Edge',
    aliases: ['edge', 'gutt'],
    displayStep: 'D',
    displayOctave: 5,
    gmMidiPitch: 38,
    notehead: 'normal',
    stem: 'up',
  },
  C5: {
    voiceKey: 'I38',
    instrumentName: 'Marching Snare Hit',
    shortCode: 'Snare',
    aliases: ['snare', 'sd', 'sn', 'hit'],
    displayStep: 'C',
    displayOctave: 5,
    gmMidiPitch: 38,
    notehead: 'normal',
    stem: 'up',
  },
  B4: {
    voiceKey: 'I38',
    instrumentName: 'Marching Snare Center',
    shortCode: 'Snare',
    aliases: ['center'],
    displayStep: 'B',
    displayOctave: 4,
    gmMidiPitch: 38,
    notehead: 'normal',
    stem: 'up',
  },
  A4: {
    voiceKey: 'I37',
    instrumentName: 'Cross Stick / Backstick',
    shortCode: 'XStick',
    aliases: ['xstick', 'cross', 'bs'],
    displayStep: 'A',
    displayOctave: 4,
    gmMidiPitch: 37,
    notehead: 'x',
    stem: 'up',
  },
};

const MARCHING_TENORS_POSITIONS: Record<string, PercussionVoiceSpec> = {
  A5: {
    voiceKey: 'I50',
    instrumentName: 'Spock Drum 2 (6")',
    shortCode: 'Spock2',
    aliases: ['spock2', 'sp2', 'shot2'],
    displayStep: 'A',
    displayOctave: 5,
    gmMidiPitch: 50,
    notehead: 'normal',
    stem: 'up',
  },
  G5: {
    voiceKey: 'I50',
    instrumentName: 'Spock Drum 1 (Shot)',
    shortCode: 'Spock',
    aliases: ['spock', 'sp', 'shot', 'spock1'],
    displayStep: 'G',
    displayOctave: 5,
    gmMidiPitch: 50,
    notehead: 'normal',
    stem: 'up',
  },
  F5: {
    voiceKey: 'I50',
    instrumentName: 'Tenor Drum 1 Rimshot',
    shortCode: 'T1Rim',
    aliases: ['t1rim', 't1x'],
    displayStep: 'F',
    displayOctave: 5,
    gmMidiPitch: 50,
    notehead: 'x',
    stem: 'up',
  },
  E5: {
    voiceKey: 'I48',
    instrumentName: 'Tenor Drum 1 (High)',
    shortCode: 'Tenor1',
    aliases: ['tenor1', 't1', 'drum1'],
    displayStep: 'E',
    displayOctave: 5,
    gmMidiPitch: 48,
    notehead: 'normal',
    stem: 'up',
  },
  D5: {
    voiceKey: 'I48',
    instrumentName: 'Tenor Drum 1',
    shortCode: 'Tenor1',
    aliases: ['t1line'],
    displayStep: 'D',
    displayOctave: 5,
    gmMidiPitch: 48,
    notehead: 'normal',
    stem: 'up',
  },
  C5: {
    voiceKey: 'I47',
    instrumentName: 'Tenor Drum 2 (Mid-High)',
    shortCode: 'Tenor2',
    aliases: ['tenor2', 't2', 'drum2'],
    displayStep: 'C',
    displayOctave: 5,
    gmMidiPitch: 47,
    notehead: 'normal',
    stem: 'up',
  },
  B4: {
    voiceKey: 'I47',
    instrumentName: 'Tenor Drum 2',
    shortCode: 'Tenor2',
    aliases: ['t2line'],
    displayStep: 'B',
    displayOctave: 4,
    gmMidiPitch: 47,
    notehead: 'normal',
    stem: 'up',
  },
  A4: {
    voiceKey: 'I45',
    instrumentName: 'Tenor Drum 3 (Mid-Low)',
    shortCode: 'Tenor3',
    aliases: ['tenor3', 't3', 'drum3'],
    displayStep: 'A',
    displayOctave: 4,
    gmMidiPitch: 45,
    notehead: 'normal',
    stem: 'up',
  },
  G4: {
    voiceKey: 'I45',
    instrumentName: 'Tenor Drum 3',
    shortCode: 'Tenor3',
    aliases: ['t3line'],
    displayStep: 'G',
    displayOctave: 4,
    gmMidiPitch: 45,
    notehead: 'normal',
    stem: 'up',
  },
  F4: {
    voiceKey: 'I41',
    instrumentName: 'Tenor Drum 4 (Low)',
    shortCode: 'Tenor4',
    aliases: ['tenor4', 't4', 'drum4'],
    displayStep: 'F',
    displayOctave: 4,
    gmMidiPitch: 41,
    notehead: 'normal',
    stem: 'up',
  },
  E4: {
    voiceKey: 'I41',
    instrumentName: 'Tenor Drum 4',
    shortCode: 'Tenor4',
    aliases: ['t4line'],
    displayStep: 'E',
    displayOctave: 4,
    gmMidiPitch: 41,
    notehead: 'normal',
    stem: 'up',
  },
};

const MARCHING_BASSES_POSITIONS: Record<string, PercussionVoiceSpec> = {
  A5: {
    voiceKey: 'I37',
    instrumentName: 'Bass Rim Click (All)',
    shortCode: 'Rim',
    aliases: ['rim', 'click'],
    displayStep: 'A',
    displayOctave: 5,
    gmMidiPitch: 37,
    notehead: 'x',
    stem: 'up',
  },
  G5: {
    voiceKey: 'I37',
    instrumentName: 'Bass Rim Click',
    shortCode: 'Rim',
    aliases: ['rim1'],
    displayStep: 'G',
    displayOctave: 5,
    gmMidiPitch: 37,
    notehead: 'x',
    stem: 'up',
  },
  F5: {
    voiceKey: 'I36',
    instrumentName: 'Marching Bass Unison',
    shortCode: 'Unison',
    aliases: ['unison', 'uni', 'all'],
    displayStep: 'F',
    displayOctave: 5,
    gmMidiPitch: 36,
    notehead: 'normal',
    stem: 'up',
  },
  E5: {
    voiceKey: 'I45',
    instrumentName: 'Marching Bass Drum 1 (High)',
    shortCode: 'Bass1',
    aliases: ['bass1', 'b1', 'bd1'],
    displayStep: 'E',
    displayOctave: 5,
    gmMidiPitch: 45,
    notehead: 'normal',
    stem: 'up',
  },
  D5: {
    voiceKey: 'I45',
    instrumentName: 'Marching Bass Drum 1',
    shortCode: 'Bass1',
    aliases: ['b1line'],
    displayStep: 'D',
    displayOctave: 5,
    gmMidiPitch: 45,
    notehead: 'normal',
    stem: 'up',
  },
  C5: {
    voiceKey: 'I43',
    instrumentName: 'Marching Bass Drum 2 (Mid-High)',
    shortCode: 'Bass2',
    aliases: ['bass2', 'b2', 'bd2'],
    displayStep: 'C',
    displayOctave: 5,
    gmMidiPitch: 43,
    notehead: 'normal',
    stem: 'up',
  },
  B4: {
    voiceKey: 'I41',
    instrumentName: 'Marching Bass Drum 3 (Mid)',
    shortCode: 'Bass3',
    aliases: ['bass3', 'b3', 'bd3'],
    displayStep: 'B',
    displayOctave: 4,
    gmMidiPitch: 41,
    notehead: 'normal',
    stem: 'up',
  },
  A4: {
    voiceKey: 'I41',
    instrumentName: 'Marching Bass Drum 3',
    shortCode: 'Bass3',
    aliases: ['b3space'],
    displayStep: 'A',
    displayOctave: 4,
    gmMidiPitch: 41,
    notehead: 'normal',
    stem: 'up',
  },
  G4: {
    voiceKey: 'I36',
    instrumentName: 'Marching Bass Drum 4 (Low)',
    shortCode: 'Bass4',
    aliases: ['bass4', 'b4', 'bd4'],
    displayStep: 'G',
    displayOctave: 4,
    gmMidiPitch: 36,
    notehead: 'normal',
    stem: 'up',
  },
  F4: {
    voiceKey: 'I36',
    instrumentName: 'Marching Bass Drum 4',
    shortCode: 'Bass4',
    aliases: ['b4space'],
    displayStep: 'F',
    displayOctave: 4,
    gmMidiPitch: 36,
    notehead: 'normal',
    stem: 'up',
  },
  E4: {
    voiceKey: 'I35',
    instrumentName: 'Marching Bass Drum 5 (Sub-Low)',
    shortCode: 'Bass5',
    aliases: ['bass5', 'b5', 'bd5'],
    displayStep: 'E',
    displayOctave: 4,
    gmMidiPitch: 35,
    notehead: 'normal',
    stem: 'up',
  },
};

const MARCHING_CYMBALS_POSITIONS: Record<string, PercussionVoiceSpec> = {
  G5: {
    voiceKey: 'I57',
    instrumentName: 'Marching Cymbals Hi-Crash',
    shortCode: 'HiCrash',
    aliases: ['hicrash', 'crash2'],
    displayStep: 'G',
    displayOctave: 5,
    gmMidiPitch: 57,
    notehead: 'x',
    stem: 'up',
  },
  E5: {
    voiceKey: 'I55',
    instrumentName: 'Marching Cymbals Sizzle / Splash',
    shortCode: 'Sizzle',
    aliases: ['sizzle', 'splash', 'sz'],
    displayStep: 'E',
    displayOctave: 5,
    gmMidiPitch: 55,
    notehead: 'x',
    stem: 'up',
  },
  C5: {
    voiceKey: 'I49',
    instrumentName: 'Marching Cymbals Crash',
    shortCode: 'Crash',
    aliases: ['crash', 'cym', 'hit'],
    displayStep: 'C',
    displayOctave: 5,
    gmMidiPitch: 49,
    notehead: 'x',
    stem: 'up',
  },
  A4: {
    voiceKey: 'I51',
    instrumentName: 'Marching Cymbals Tap / Ride',
    shortCode: 'Tap',
    aliases: ['tap', 'ride', 'choke'],
    displayStep: 'A',
    displayOctave: 4,
    gmMidiPitch: 51,
    notehead: 'x',
    stem: 'up',
  },
};

export const PERCUSSION_PRESETS: PercussionPresetDefinition[] = [
  {
    id: 'mixed-percussion',
    label: 'MuseScore Mixed Percussion (Concert)',
    category: 'Mixed & Concert',
    shortLegend: 'G5: Crash (×) · F5: Tri (×) · E5: Tamb · C5: Snare · A4: Field · F4: Bass Drum',
    positions: MIXED_PERCUSSION_POSITIONS,
    defaultVoice: MIXED_PERCUSSION_POSITIONS.C5,
  },
  {
    id: 'drumset',
    label: 'MuseScore Drumset (5-Line Kit)',
    category: 'Mixed & Concert',
    shortLegend: 'A5: Crash (×) · G5: Hi-Hat (×) · F5: Ride (×) · E5/D5: Toms · C5: Snare · F4: Kick',
    positions: DRUMSET_POSITIONS,
    defaultVoice: DRUMSET_POSITIONS.C5,
  },
  {
    id: 'marching-snare',
    label: 'Marching Snare (MDL)',
    category: 'Marching (MDL)',
    shortLegend: 'G5: Rim (×) · F5: Rimshot (×) · C5: Snare Hit · A4: Cross Stick (×)',
    positions: MARCHING_SNARE_POSITIONS,
    defaultVoice: MARCHING_SNARE_POSITIONS.C5,
  },
  {
    id: 'marching-tenors',
    label: 'Marching Tenors / Quads (MDL)',
    category: 'Marching (MDL)',
    shortLegend: 'G5: Spock · E5: Tenor 1 · C5: Tenor 2 · A4: Tenor 3 · F4: Tenor 4',
    positions: MARCHING_TENORS_POSITIONS,
    defaultVoice: MARCHING_TENORS_POSITIONS.C5,
  },
  {
    id: 'marching-basses',
    label: 'Marching Bass Drums (5-Drum MDL)',
    category: 'Marching (MDL)',
    shortLegend: 'F5: Unison · E5: Bass 1 · C5: Bass 2 · B4/A4: Bass 3 · G4/F4: Bass 4 · E4: Bass 5',
    positions: MARCHING_BASSES_POSITIONS,
    defaultVoice: MARCHING_BASSES_POSITIONS.C5,
  },
  {
    id: 'marching-cymbals',
    label: 'Marching Cymbals (MDL)',
    category: 'Marching (MDL)',
    shortLegend: 'G5: Hi-Crash (×) · E5: Sizzle (×) · C5: Crash (×) · A4: Tap/Choke (×)',
    positions: MARCHING_CYMBALS_POSITIONS,
    defaultVoice: MARCHING_CYMBALS_POSITIONS.C5,
  },
  {
    id: 'concert-snare',
    label: 'Concert Snare Drum (Single)',
    category: 'Single Instrument',
    shortLegend: 'C5: Concert Snare Drum (GM 38) · F5: Rimshot (GM 40)',
    positions: {
      F5: MARCHING_SNARE_POSITIONS.F5,
      C5: MIXED_PERCUSSION_POSITIONS.C5,
      A4: MARCHING_SNARE_POSITIONS.A4,
    },
    defaultVoice: MIXED_PERCUSSION_POSITIONS.C5,
  },
  {
    id: 'concert-bass-drum',
    label: 'Concert Bass Drum (Single)',
    category: 'Single Instrument',
    shortLegend: 'F4: Concert Bass Drum (GM 36)',
    positions: {
      F4: MIXED_PERCUSSION_POSITIONS.F4,
      C5: {
        ...MIXED_PERCUSSION_POSITIONS.F4,
        displayStep: 'C',
        displayOctave: 5,
      },
    },
    defaultVoice: MIXED_PERCUSSION_POSITIONS.F4,
  },
  {
    id: 'concert-cymbals',
    label: 'Crash / Suspended Cymbals (Single)',
    category: 'Single Instrument',
    shortLegend: 'G5/C5: Crash & Suspended Cymbals (×, GM 49)',
    positions: {
      G5: MIXED_PERCUSSION_POSITIONS.G5,
      C5: {
        ...MIXED_PERCUSSION_POSITIONS.G5,
        displayStep: 'C',
        displayOctave: 5,
      },
    },
    defaultVoice: MIXED_PERCUSSION_POSITIONS.G5,
  },
  {
    id: 'triangle',
    label: 'Triangle (Single)',
    category: 'Single Instrument',
    shortLegend: 'F5/C5: Concert Triangle (×, GM 81)',
    positions: {
      F5: MIXED_PERCUSSION_POSITIONS.F5,
      C5: {
        ...MIXED_PERCUSSION_POSITIONS.F5,
        displayStep: 'C',
        displayOctave: 5,
      },
    },
    defaultVoice: MIXED_PERCUSSION_POSITIONS.F5,
  },
  {
    id: 'tambourine',
    label: 'Tambourine (Single)',
    category: 'Single Instrument',
    shortLegend: 'E5/C5: Concert Tambourine (GM 54)',
    positions: {
      E5: MIXED_PERCUSSION_POSITIONS.E5,
      C5: {
        ...MIXED_PERCUSSION_POSITIONS.E5,
        displayStep: 'C',
        displayOctave: 5,
      },
    },
    defaultVoice: MIXED_PERCUSSION_POSITIONS.E5,
  },
];

const PRESET_BY_ID = new Map<PercussionPresetId, PercussionPresetDefinition>(
  PERCUSSION_PRESETS.map((p) => [p.id, p])
);

export function getPercussionPresetById(id?: string | null): PercussionPresetDefinition {
  if (id && PRESET_BY_ID.has(id as PercussionPresetId)) {
    return PRESET_BY_ID.get(id as PercussionPresetId)!;
  }
  return PRESET_BY_ID.get('mixed-percussion')!;
}

/**
 * Automatically selects the most appropriate MuseScore percussion readout preset
 * from an identified part's name, abbreviation, and section.
 */
export function inferPercussionPresetId(part: {
  name?: string;
  shortName?: string;
  section?: string;
  percussionPreset?: string;
}): PercussionPresetId {
  if (part.percussionPreset && PRESET_BY_ID.has(part.percussionPreset as PercussionPresetId)) {
    return part.percussionPreset as PercussionPresetId;
  }

  const text = `${part.name || ''} ${part.shortName || ''}`.toLowerCase();

  // Marching Percussion (MDL)
  if (/\b(tenors?|quads?|quints?|multi-?tenors?|marching\s*tenors?|mt\.?)\b/.test(text)) {
    return 'marching-tenors';
  }
  if (/\b(marching\s*bass|bass\s*drums?|basses|tonal\s*bass|mb\.?)\b/.test(text) && !/\bconcert\s*bass\b/.test(text)) {
    if (/\b(drums|basses|line|marching|1\s*-\s*[45])\b/.test(text)) {
      return 'marching-basses';
    }
  }
  if (/\b(marching\s*snare|snare\s*line)\b/.test(text)) {
    return 'marching-snare';
  }
  if (/\b(marching\s*cym|cymbal\s*line)\b/.test(text)) {
    return 'marching-cymbals';
  }

  // Drumset / Kit
  if (/\b(drum\s*set|drumset|drum\s*kit|trap\s*set|kit|drums)\b/.test(text)) {
    return 'drumset';
  }

  // Dedicated Single-Instrument Concert Percussion (only when not combined with "+" or "&" or "/")
  const isCombined = /[+&/]|\band\b|\bwith\b/.test(text);
  if (!isCombined) {
    if (/\b(triangle|tri\.?)\b/.test(text)) return 'triangle';
    if (/\b(tambourine|tamb\.?)\b/.test(text)) return 'tambourine';
    if (/\b(snare\s*drum|snare|s\.?\s*d\.?|tamburo)\b/.test(text)) return 'concert-snare';
    if (/\b(bass\s*drum|b\.?\s*d\.?|gran\s*cassa|grosse\s*caisse)\b/.test(text)) {
      return 'concert-bass-drum';
    }
    if (/\b(cymbals?|crash|suspended\s*cym|piatti|becken|cym\.?)\b/.test(text)) {
      return 'concert-cymbals';
    }
  }

  return 'mixed-percussion';
}

/**
 * Resolves a canonical percussion staff coordinate (`displayStep`, `displayOctave`)
 * to its closest MuseScore PercussionVoiceSpec within the given preset.
 */
export function resolvePercussionVoiceForCoordinate(
  preset: PercussionPresetDefinition,
  displayStep: 'C' | 'D' | 'E' | 'F' | 'G' | 'A' | 'B',
  displayOctave: number
): {
  voice: PercussionVoiceSpec;
  displayStep: 'C' | 'D' | 'E' | 'F' | 'G' | 'A' | 'B';
  displayOctave: number;
} {
  const exactKey = `${displayStep}${displayOctave}`;
  if (preset.positions[exactKey]) {
    return {
      voice: preset.positions[exactKey],
      displayStep,
      displayOctave,
    };
  }

  // Find closest defined staff coordinate by diatonic distance
  const targetDiat = stepOctaveToDiatonic(displayStep, displayOctave);
  let bestVoice = preset.defaultVoice;
  let bestDist = Infinity;

  for (const spec of Object.values(preset.positions)) {
    const specDiat = stepOctaveToDiatonic(spec.displayStep, spec.displayOctave);
    const dist = Math.abs(specDiat - targetDiat);
    if (dist < bestDist) {
      bestDist = dist;
      bestVoice = spec;
    }
  }

  return {
    voice: bestVoice,
    displayStep,
    displayOctave,
  };
}

/**
 * Resolves a human-entered drum token (e.g., "Snare", "SD", "Kick", "BD", "Crash", "T1", "B3")
 * to a PercussionVoiceSpec inside the active preset (or across all presets as fallback).
 */
export function resolvePercussionTokenAlias(
  rawTokenName: string,
  presetId?: string | null
): PercussionVoiceSpec | null {
  const query = rawTokenName.trim().toLowerCase();
  if (!query) return null;

  const activePreset = getPercussionPresetById(presetId);

  const matchInPreset = (preset: PercussionPresetDefinition): PercussionVoiceSpec | null => {
    for (const spec of Object.values(preset.positions)) {
      if (spec.shortCode.toLowerCase() === query) return spec;
      if (spec.aliases.some((a) => a.toLowerCase() === query)) return spec;
      if (spec.instrumentName.toLowerCase() === query) return spec;
    }
    return null;
  };

  const direct = matchInPreset(activePreset);
  if (direct) return direct;

  for (const preset of PERCUSSION_PRESETS) {
    const found = matchInPreset(preset);
    if (found) return found;
  }

  return null;
}

/**
 * Returns a deduplicated list of all PercussionVoiceSpecs defined in a preset,
 * ordered by voiceKey, for emitting `<score-instrument>` and `<midi-instrument>` headers.
 */
export function getUniquePresetVoices(preset: PercussionPresetDefinition): PercussionVoiceSpec[] {
  const byKey = new Map<string, PercussionVoiceSpec>();
  for (const spec of Object.values(preset.positions)) {
    if (!byKey.has(spec.voiceKey)) {
      byKey.set(spec.voiceKey, spec);
    }
  }
  if (!byKey.has(preset.defaultVoice.voiceKey)) {
    byKey.set(preset.defaultVoice.voiceKey, preset.defaultVoice);
  }
  return Array.from(byKey.values());
}
