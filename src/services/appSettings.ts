/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export type PrimaryAudioEngineMode = 'doseedo_cloud' | 'web_soundfont' | 'local_synth';
export type TestPhrasePreset = 'arpeggio' | 'fanfare' | 'cadence' | 'scale' | 'single_note';

export interface PartituraAppSettings {
  // 1. Audio & Playback Engine
  primaryAudioEngine: PrimaryAudioEngineMode;
  showSecondaryWebSoundfontControls: boolean;
  masterVolumePct: number;
  defaultTempoBpm: number;
  doseedoAutoPlayOnRender: boolean;
  doseedoFallbackToLocalSynth: boolean;
  doseedoDefaultSoloInstrument: string;
  webSoundfontDefaultInstrument: string;
  webSoundfontPreloadOnStartup: boolean;
  webSoundfontNoteGain: number;
  concertPitchReferenceHz: number;

  // 2. homr OMR Transcription Engine
  homrBatchSize: number;
  homrMaxStripWidthPx: number;
  homrStripJpegQuality: number;
  homrEnableDiskCache: boolean;
  homrSkipHighContrastSecondPass: boolean;
  homrAutoRhythmCheck: boolean;
  homrLongPollWaitMs: number;
  homrAutoRetryOnProxyTimeout: boolean;
  soloDefaultDetectTitle: boolean;
  soloDefaultLargePage: boolean;

  // 3. PDF Pre-Processing, Stave & Barline Detection
  pdfRenderScale: number;
  defaultCanvasZoom: number;
  defaultOverlayMode: 'labels' | 'ribbons' | 'none';
  showClefKeyTableByDefault: boolean;
  autoSnapClefKeyOnIdentify: boolean;
  staveDividerMinGapUnits: number;
  barlineMinGapUnits: number;
  stripVerticalPaddingUnits: number;
  stitchAllPagesByDefault: boolean;

  // 4. MusicXML, Transposition & Percussion Post-Processing
  autoTransposeToConcertPitchInFullScore: boolean;
  stripRedundantMidSystemClefsAndKeys: boolean;
  normalizeMeasureNumbersAcrossPages: boolean;
  defaultPercussionPreset: string;
  autoDetectTacetMeasures: boolean;

  // 5. Project Storage, .ptra Archives & Workspace
  autoSaveToBrowser: boolean;
  autoSyncToGoogleCloud: boolean;
  includeRenderedAudioInPtra: boolean;
  includeMidiInZipExport: boolean;
  defaultLockPtraToOwner: boolean;
  enableStudioDeskShortcut: boolean;
}

export const DEFAULT_APP_SETTINGS: PartituraAppSettings = {
  // 1. Audio & Playback Engine
  primaryAudioEngine: 'doseedo_cloud',
  showSecondaryWebSoundfontControls: true,
  masterVolumePct: 100,
  defaultTempoBpm: 108,
  doseedoAutoPlayOnRender: true,
  doseedoFallbackToLocalSynth: true,
  doseedoDefaultSoloInstrument: 'violin',
  webSoundfontDefaultInstrument: 'violin',
  webSoundfontPreloadOnStartup: false,
  webSoundfontNoteGain: 1.0,
  concertPitchReferenceHz: 440,

  // 2. homr OMR Transcription Engine
  homrBatchSize: 4,
  homrMaxStripWidthPx: 1920,
  homrStripJpegQuality: 0.9,
  homrEnableDiskCache: true,
  homrSkipHighContrastSecondPass: true,
  homrAutoRhythmCheck: true,
  homrLongPollWaitMs: 4000,
  homrAutoRetryOnProxyTimeout: true,
  soloDefaultDetectTitle: false,
  soloDefaultLargePage: false,

  // 3. PDF Pre-Processing, Stave & Barline Detection
  pdfRenderScale: 2.0,
  defaultCanvasZoom: 0.85,
  defaultOverlayMode: 'labels',
  showClefKeyTableByDefault: true,
  autoSnapClefKeyOnIdentify: true,
  staveDividerMinGapUnits: 6,
  barlineMinGapUnits: 15,
  stripVerticalPaddingUnits: 2,
  stitchAllPagesByDefault: true,

  // 4. MusicXML, Transposition & Percussion Post-Processing
  autoTransposeToConcertPitchInFullScore: false,
  stripRedundantMidSystemClefsAndKeys: true,
  normalizeMeasureNumbersAcrossPages: true,
  defaultPercussionPreset: 'mixed-percussion',
  autoDetectTacetMeasures: true,

  // 5. Project Storage, .ptra Archives & Workspace
  autoSaveToBrowser: true,
  autoSyncToGoogleCloud: true,
  includeRenderedAudioInPtra: true,
  includeMidiInZipExport: true,
  defaultLockPtraToOwner: false,
  enableStudioDeskShortcut: true,
};

const STORAGE_KEY = 'partitura.app.settings.v1';
const SETTINGS_EVENT_NAME = 'partitura:settings-updated';

export function loadAppSettings(): PartituraAppSettings {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_APP_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<PartituraAppSettings>;
    return {
      ...DEFAULT_APP_SETTINGS,
      ...parsed,
    };
  } catch {
    return { ...DEFAULT_APP_SETTINGS };
  }
}

export function saveAppSettings(next: PartituraAppSettings): PartituraAppSettings {
  const merged: PartituraAppSettings = {
    ...DEFAULT_APP_SETTINGS,
    ...next,
  };
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(merged));
    window.dispatchEvent(new CustomEvent(SETTINGS_EVENT_NAME, { detail: merged }));
  } catch {
    // ignore storage quota errors
  }
  return merged;
}

export function updateAppSettings(patch: Partial<PartituraAppSettings>): PartituraAppSettings {
  const current = loadAppSettings();
  return saveAppSettings({ ...current, ...patch });
}

export function resetAppSettingsToDefaults(): PartituraAppSettings {
  return saveAppSettings({ ...DEFAULT_APP_SETTINGS });
}

export function subscribeToAppSettings(
  callback: (settings: PartituraAppSettings) => void
): () => void {
  const handler = (e: Event) => {
    const custom = e as CustomEvent<PartituraAppSettings>;
    if (custom.detail) {
      callback(custom.detail);
    } else {
      callback(loadAppSettings());
    }
  };
  window.addEventListener(SETTINGS_EVENT_NAME, handler);
  return () => window.removeEventListener(SETTINGS_EVENT_NAME, handler);
}

export interface TestPhraseNote {
  step: string;
  alter?: number;
  octave: number;
  midi: number;
  pitchLabel: string;
  startBeats: number;
  durationBeats: number;
  type: 'quarter' | 'eighth' | 'half' | 'whole';
  isChord?: boolean;
}

export function getTestPhraseNotes(
  preset: TestPhrasePreset,
  baseOctave: number = 4
): TestPhraseNote[] {
  const oct = Math.max(2, Math.min(6, baseOctave));
  const toMidi = (stepOffset: number, octaveVal: number) => (octaveVal + 1) * 12 + stepOffset;

  if (preset === 'single_note') {
    return [
      {
        step: 'C',
        octave: oct,
        midi: toMidi(0, oct),
        pitchLabel: `C${oct}`,
        startBeats: 0,
        durationBeats: 2.0,
        type: 'half',
      },
    ];
  }

  if (preset === 'fanfare') {
    return [
      {
        step: 'C',
        octave: oct,
        midi: toMidi(0, oct),
        pitchLabel: `C${oct}`,
        startBeats: 0,
        durationBeats: 0.5,
        type: 'eighth',
      },
      {
        step: 'G',
        octave: oct,
        midi: toMidi(7, oct),
        pitchLabel: `G${oct}`,
        startBeats: 0.5,
        durationBeats: 0.5,
        type: 'eighth',
      },
      {
        step: 'C',
        octave: oct + 1,
        midi: toMidi(0, oct + 1),
        pitchLabel: `C${oct + 1}`,
        startBeats: 1.0,
        durationBeats: 1.0,
        type: 'quarter',
      },
      {
        step: 'E',
        octave: oct + 1,
        midi: toMidi(4, oct + 1),
        pitchLabel: `E${oct + 1}`,
        startBeats: 2.0,
        durationBeats: 0.5,
        type: 'eighth',
      },
      {
        step: 'D',
        octave: oct + 1,
        midi: toMidi(2, oct + 1),
        pitchLabel: `D${oct + 1}`,
        startBeats: 2.5,
        durationBeats: 0.5,
        type: 'eighth',
      },
      {
        step: 'G',
        octave: oct + 1,
        midi: toMidi(7, oct + 1),
        pitchLabel: `G${oct + 1}`,
        startBeats: 3.0,
        durationBeats: 2.0,
        type: 'half',
      },
    ];
  }

  if (preset === 'cadence') {
    // I - IV - V - I chordal progression
    return [
      // Beat 0: C major triad
      { step: 'C', octave: oct, midi: toMidi(0, oct), pitchLabel: `C${oct}`, startBeats: 0, durationBeats: 1, type: 'quarter' },
      { step: 'E', octave: oct, midi: toMidi(4, oct), pitchLabel: `E${oct}`, startBeats: 0, durationBeats: 1, type: 'quarter', isChord: true },
      { step: 'G', octave: oct, midi: toMidi(7, oct), pitchLabel: `G${oct}`, startBeats: 0, durationBeats: 1, type: 'quarter', isChord: true },
      // Beat 1: F major triad
      { step: 'C', octave: oct, midi: toMidi(0, oct), pitchLabel: `C${oct}`, startBeats: 1, durationBeats: 1, type: 'quarter' },
      { step: 'F', octave: oct, midi: toMidi(5, oct), pitchLabel: `F${oct}`, startBeats: 1, durationBeats: 1, type: 'quarter', isChord: true },
      { step: 'A', octave: oct, midi: toMidi(9, oct), pitchLabel: `A${oct}`, startBeats: 1, durationBeats: 1, type: 'quarter', isChord: true },
      // Beat 2: G major triad
      { step: 'B', octave: oct - 1, midi: toMidi(11, oct - 1), pitchLabel: `B${oct - 1}`, startBeats: 2, durationBeats: 1, type: 'quarter' },
      { step: 'D', octave: oct, midi: toMidi(2, oct), pitchLabel: `D${oct}`, startBeats: 2, durationBeats: 1, type: 'quarter', isChord: true },
      { step: 'G', octave: oct, midi: toMidi(7, oct), pitchLabel: `G${oct}`, startBeats: 2, durationBeats: 1, type: 'quarter', isChord: true },
      // Beat 3: C major final chord
      { step: 'C', octave: oct, midi: toMidi(0, oct), pitchLabel: `C${oct}`, startBeats: 3, durationBeats: 2, type: 'half' },
      { step: 'E', octave: oct, midi: toMidi(4, oct), pitchLabel: `E${oct}`, startBeats: 3, durationBeats: 2, type: 'half', isChord: true },
      { step: 'C', octave: oct + 1, midi: toMidi(0, oct + 1), pitchLabel: `C${oct + 1}`, startBeats: 3, durationBeats: 2, type: 'half', isChord: true },
    ];
  }

  if (preset === 'scale') {
    const steps: Array<{ s: string; off: number; oDelta: number }> = [
      { s: 'C', off: 0, oDelta: 0 },
      { s: 'D', off: 2, oDelta: 0 },
      { s: 'E', off: 4, oDelta: 0 },
      { s: 'F', off: 5, oDelta: 0 },
      { s: 'G', off: 7, oDelta: 0 },
      { s: 'A', off: 9, oDelta: 0 },
      { s: 'B', off: 11, oDelta: 0 },
      { s: 'C', off: 0, oDelta: 1 },
    ];
    return steps.map((item, idx) => ({
      step: item.s,
      octave: oct + item.oDelta,
      midi: toMidi(item.off, oct + item.oDelta),
      pitchLabel: `${item.s}${oct + item.oDelta}`,
      startBeats: idx * 0.5,
      durationBeats: idx === steps.length - 1 ? 1.5 : 0.5,
      type: idx === steps.length - 1 ? 'quarter' : 'eighth',
    }));
  }

  // Default: 'arpeggio' (C - E - G - C5 - G - E - C)
  const arp: Array<{ s: string; off: number; oDelta: number; dur: number; t: 'eighth' | 'half' }> = [
    { s: 'C', off: 0, oDelta: 0, dur: 0.5, t: 'eighth' },
    { s: 'E', off: 4, oDelta: 0, dur: 0.5, t: 'eighth' },
    { s: 'G', off: 7, oDelta: 0, dur: 0.5, t: 'eighth' },
    { s: 'C', off: 0, oDelta: 1, dur: 0.5, t: 'eighth' },
    { s: 'G', off: 7, oDelta: 0, dur: 0.5, t: 'eighth' },
    { s: 'E', off: 4, oDelta: 0, dur: 0.5, t: 'eighth' },
    { s: 'C', off: 0, oDelta: 0, dur: 1.5, t: 'half' },
  ];
  let beat = 0;
  return arp.map((item) => {
    const start = beat;
    beat += item.dur;
    return {
      step: item.s,
      octave: oct + item.oDelta,
      midi: toMidi(item.off, oct + item.oDelta),
      pitchLabel: `${item.s}${oct + item.oDelta}`,
      startBeats: start,
      durationBeats: item.dur,
      type: item.t,
    };
  });
}

export function buildTestPhraseMusicXml(
  preset: TestPhrasePreset,
  partName: string,
  bpm: number = 108,
  baseOctave: number = 4
): string {
  const notes = getTestPhraseNotes(preset, baseOctave);
  const divisions = 4; // 4 divisions per quarter note

  const notesXml = notes
    .map((n) => {
      const durDivs = Math.max(1, Math.round(n.durationBeats * divisions));
      const chordTag = n.isChord ? '        <chord/>\n' : '';
      const alterTag =
        typeof n.alter === 'number' && n.alter !== 0 ? `          <alter>${n.alter}</alter>\n` : '';
      return `      <note>
${chordTag}        <pitch>
          <step>${n.step}</step>
${alterTag}          <octave>${n.octave}</octave>
        </pitch>
        <duration>${durDivs}</duration>
        <type>${n.type}</type>
      </note>`;
    })
    .join('\n');

  const safePartName = partName.replace(/[<>&'"]/g, '');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 3.1 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">
<score-partwise version="3.1">
  <part-list>
    <score-part id="P1">
      <part-name>${safePartName}</part-name>
    </score-part>
  </part-list>
  <part id="P1">
    <measure number="1">
      <attributes>
        <divisions>${divisions}</divisions>
        <key><fifths>0</fifths></key>
        <time><beats>4</beats><beat-type>4</beat-type></time>
        <clef><sign>G</sign><line>2</line></clef>
      </attributes>
      <direction placement="above">
        <direction-type>
          <metronome>
            <beat-unit>quarter</beat-unit>
            <per-minute>${Math.round(bpm)}</per-minute>
          </metronome>
        </direction-type>
        <sound tempo="${Math.round(bpm)}"/>
      </direction>
${notesXml}
    </measure>
  </part>
</score-partwise>`;
}
