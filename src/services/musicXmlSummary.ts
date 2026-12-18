/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Lightweight browser-side MusicXML parser (DOMParser) for summarizing and inspecting
 * real .musicxml files returned by the homr Cloud Run microservice.
 */

import {
  formatTransposeIntervalLabel,
  transposeWrittenPitchToConcert,
} from './keyTransposition';
import {
  getPercussionPresetById,
  inferPercussionPresetId,
  resolvePercussionVoiceForCoordinate,
} from './percussionDrumMaps';

export interface MusicXmlMeasurePreview {
  number: string;
  tokens: string[]; // Written pitches or drum short codes: e.g. ["C5(q)", "E5(q)"] or ["Snare(q)", "Crash(q)"]
  concertTokens?: string[]; // Sounding concert pitches when transposing, or canonical staff coordinates (e.g. ["C5(q)", "G5(q)"]) when unpitched
  actualBeats: number;
  expectedBeats: number;
  timeSignature: string;
  isBalanced: boolean;
}

export interface MusicXmlPartMeta {
  index: number;
  id: string;
  name: string;
  measureCount: number;
}

export interface MusicXmlTransposeSpec {
  diatonic: number;
  chromatic: number;
  octaveChange: number;
}

export interface MusicXmlSummary {
  partCount: number;
  measureCount: number;
  noteCount: number;
  restCount: number;
  partName: string;
  workTitle?: string;
  parts?: MusicXmlPartMeta[];
  clefLabel: string;
  keyLabel: string;
  timeSignature: string;
  transposeLabel: string;
  transpose: MusicXmlTransposeSpec;
  isUnpitched?: boolean;
  percussionPresetId?: string;
  measures: MusicXmlMeasurePreview[];
}

const FIFTHS_TO_KEY: Record<number, string> = {
  [-7]: '7♭ · C♭/A♭m',
  [-6]: '6♭ · G♭/E♭m',
  [-5]: '5♭ · D♭/B♭m',
  [-4]: '4♭ · A♭/Fm',
  [-3]: '3♭ · E♭/Cm',
  [-2]: '2♭ · B♭/Gm',
  [-1]: '1♭ · F/Dm',
  0: '0 · C/Am',
  1: '1♯ · G/Em',
  2: '2♯ · D/Bm',
  3: '3♯ · A/F♯m',
  4: '4♯ · E/C♯m',
  5: '5♯ · B/G♯m',
  6: '6♯ · F♯/D♯m',
  7: '7♯ · C♯/A♯m',
};

const TYPE_ABBREV: Record<string, string> = {
  whole: 'w',
  half: 'h',
  quarter: 'q',
  eighth: '8',
  '16th': '16',
  '32nd': '32',
  '64th': '64',
};

export function formatBeatValue(val: number): string {
  if (!Number.isFinite(val)) return '0';
  const rounded = Math.round(val * 1000) / 1000;
  if (Math.abs(rounded - Math.round(rounded)) < 0.005) {
    return String(Math.round(rounded));
  }
  return rounded.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

export function summarizeMusicXml(
  xmlText: string,
  partIndex: number = 0,
  percussionPresetOverride?: string
): MusicXmlSummary {
  const fallback: MusicXmlSummary = {
    partCount: 0,
    measureCount: 0,
    noteCount: 0,
    restCount: 0,
    partName: '',
    workTitle: '',
    parts: [],
    clefLabel: '—',
    keyLabel: '—',
    timeSignature: '—',
    transposeLabel: 'Concert',
    transpose: { diatonic: 0, chromatic: 0, octaveChange: 0 },
    isUnpitched: false,
    measures: [],
  };

  if (!xmlText || !xmlText.trim()) return fallback;

  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, 'application/xml');
    if (doc.querySelector('parsererror')) {
      return fallback;
    }

    const parts = Array.from(doc.querySelectorAll('part'));
    const scorePartNodes = Array.from(doc.querySelectorAll('part-list > score-part'));
    const partNamesById = new Map<string, string>();
    const hasMidiUnpitchedByPartId = new Set<string>();
    for (const sp of scorePartNodes) {
      const id = sp.getAttribute('id') || '';
      const nm = sp.querySelector('part-name')?.textContent?.trim() || '';
      if (id) partNamesById.set(id, nm);
      if (id && (sp.querySelector('midi-unpitched') || sp.querySelector('midi-channel')?.textContent?.trim() === '10')) {
        hasMidiUnpitchedByPartId.add(id);
      }
    }

    const partMetas: MusicXmlPartMeta[] = parts.map((p, idx) => {
      const id = p.getAttribute('id') || `P${idx + 1}`;
      return {
        index: idx,
        id,
        name: partNamesById.get(id) || `Part ${idx + 1}`,
        measureCount: p.querySelectorAll('measure').length,
      };
    });

    const safeIdx = Math.max(0, Math.min(Math.max(0, parts.length - 1), partIndex));
    const activePart = parts[safeIdx];
    const measureNodes = activePart
      ? Array.from(activePart.querySelectorAll('measure'))
      : Array.from(doc.querySelectorAll('measure'));

    const workTitle =
      doc.querySelector('work > work-title')?.textContent?.trim() ||
      doc.querySelector('movement-title')?.textContent?.trim() ||
      '';

    const activePartId = activePart?.getAttribute('id') || '';
    const partName =
      (activePartId && partNamesById.get(activePartId)) ||
      doc.querySelector('part-list > score-part > part-name')?.textContent?.trim() ||
      '';

    const scopeRoot: ParentNode = activePart || doc;

    // Extract opening clef, key, time signature, and transposition
    const clefSign = scopeRoot.querySelector('clef > sign')?.textContent?.trim() || '';
    const clefLine = scopeRoot.querySelector('clef > line')?.textContent?.trim() || '';
    let clefLabel = '—';
    if (clefSign === 'G') clefLabel = 'Treble';
    else if (clefSign === 'F') clefLabel = 'Bass';
    else if (clefSign === 'C' && clefLine === '3') clefLabel = 'Alto';
    else if (clefSign === 'C' && clefLine === '4') clefLabel = 'Tenor';
    else if (clefSign.toLowerCase() === 'percussion') clefLabel = 'Perc.';
    else if (clefSign) clefLabel = `${clefSign}${clefLine}`;

    const isUnpitched =
      clefSign.toLowerCase() === 'percussion' ||
      Boolean(activePartId && hasMidiUnpitchedByPartId.has(activePartId)) ||
      Boolean(scopeRoot.querySelector('unpitched'));

    const resolvedPercPresetId = isUnpitched
      ? inferPercussionPresetId({
          name: partName,
          percussionPreset: percussionPresetOverride,
        })
      : undefined;
    const activePercPreset = resolvedPercPresetId
      ? getPercussionPresetById(resolvedPercPresetId)
      : null;

    const fifthsRaw = scopeRoot.querySelector('key > fifths')?.textContent?.trim();
    const fifthsNum = fifthsRaw !== undefined && fifthsRaw !== '' ? parseInt(fifthsRaw, 10) : NaN;
    const keyLabel = isUnpitched
      ? 'Unpitched'
      : Number.isFinite(fifthsNum)
      ? FIFTHS_TO_KEY[fifthsNum] || `${fifthsNum}`
      : '—';

    const beats = scopeRoot.querySelector('time > beats')?.textContent?.trim();
    const beatType = scopeRoot.querySelector('time > beat-type')?.textContent?.trim();
    const timeSignature = beats && beatType ? `${beats}/${beatType}` : '—';

    const trDiatonicRaw = scopeRoot.querySelector('transpose > diatonic')?.textContent?.trim();
    const trChromaticRaw = scopeRoot.querySelector('transpose > chromatic')?.textContent?.trim();
    const trOctaveRaw = scopeRoot.querySelector('transpose > octave-change')?.textContent?.trim();
    const trDiatonic = trDiatonicRaw ? parseInt(trDiatonicRaw, 10) || 0 : 0;
    const trChromatic = trChromaticRaw ? parseInt(trChromaticRaw, 10) || 0 : 0;
    const trOctave = trOctaveRaw ? parseInt(trOctaveRaw, 10) || 0 : 0;
    const transposeLabel = isUnpitched
      ? activePercPreset?.label || 'Unpitched'
      : formatTransposeIntervalLabel(trDiatonic, trChromatic, trOctave);
    const isTransposing =
      !isUnpitched && (trDiatonic !== 0 || trChromatic !== 0 || trOctave !== 0);

    let noteCount = 0;
    let restCount = 0;
    let activeDivisions = 4;
    let activeBeats = 4;
    let activeBeatType = 4;
    let activeTrDiatonic = trDiatonic;
    let activeTrChromatic = trChromatic;
    let activeTrOctave = trOctave;
    const measures: MusicXmlMeasurePreview[] = [];

    for (let i = 0; i < measureNodes.length; i++) {
      const m = measureNodes[i];
      const num = m.getAttribute('number') || String(i + 1);

      const divRaw = m.querySelector('attributes > divisions')?.textContent?.trim();
      if (divRaw) {
        const parsedDiv = parseInt(divRaw, 10);
        if (Number.isFinite(parsedDiv) && parsedDiv > 0) activeDivisions = parsedDiv;
      }
      const mBeatsRaw = m.querySelector('attributes > time > beats')?.textContent?.trim();
      const mBeatTypeRaw = m.querySelector('attributes > time > beat-type')?.textContent?.trim();
      if (mBeatsRaw && mBeatTypeRaw) {
        const pb = parseInt(mBeatsRaw, 10);
        const pbt = parseInt(mBeatTypeRaw, 10);
        if (Number.isFinite(pb) && pb > 0 && Number.isFinite(pbt) && pbt > 0) {
          activeBeats = pb;
          activeBeatType = pbt;
        }
      }
      const mTrEl = m.querySelector('attributes > transpose');
      if (mTrEl) {
        activeTrDiatonic = parseInt(mTrEl.querySelector('diatonic')?.textContent?.trim() || '0', 10) || 0;
        activeTrChromatic = parseInt(mTrEl.querySelector('chromatic')?.textContent?.trim() || '0', 10) || 0;
        activeTrOctave = parseInt(mTrEl.querySelector('octave-change')?.textContent?.trim() || '0', 10) || 0;
      }

      const tokens: string[] = [];
      const concertTokens: string[] = [];
      const notes = Array.from(m.querySelectorAll('note'));
      let voice1DurSum = 0;

      for (const n of notes) {
        const isGrace = Boolean(n.querySelector('grace'));
        const isRest = Boolean(n.querySelector('rest'));
        const typeStr = n.querySelector('type')?.textContent?.trim() || '';
        const durShort = TYPE_ABBREV[typeStr] || typeStr.slice(0, 2) || '';
        const isChord = Boolean(n.querySelector('chord'));
        const dotCount = n.querySelectorAll('dot').length;
        const dotMark = dotCount >= 2 ? '..' : dotCount === 1 ? '.' : '';

        const voice = n.querySelector('voice')?.textContent?.trim() || '1';
        const durVal = parseInt(n.querySelector('duration')?.textContent?.trim() || '0', 10);
        if (!isGrace && !isChord && voice === '1' && Number.isFinite(durVal) && durVal > 0) {
          voice1DurSum += durVal;
        }

        if (isRest) {
          restCount++;
          const restToken = `rest${durShort ? `(${durShort}${dotMark})` : ''}`;
          tokens.push(restToken);
          if (isTransposing || isUnpitched) concertTokens.push(restToken);
        } else {
          noteCount++;
          const unpitchedEl = n.querySelector('unpitched');
          if (unpitchedEl || (isUnpitched && activePercPreset)) {
            const dispStep = (
              unpitchedEl?.querySelector('display-step')?.textContent?.trim() ||
              n.querySelector('pitch > step')?.textContent?.trim() ||
              'C'
            ).toUpperCase() as any;
            const dispOctStr =
              unpitchedEl?.querySelector('display-octave')?.textContent?.trim() ||
              n.querySelector('pitch > octave')?.textContent?.trim() ||
              '5';
            const dispOctNum = parseInt(dispOctStr, 10);
            const safeOct = Number.isFinite(dispOctNum) ? dispOctNum : 5;

            const preset = activePercPreset || getPercussionPresetById('mixed-percussion');
            const resolved = resolvePercussionVoiceForCoordinate(preset, dispStep, safeOct);
            const drumLabel = resolved.voice.shortCode;
            const staffPosLabel = `${dispStep}${safeOct}`;

            if (isChord && tokens.length > 0) {
              tokens[tokens.length - 1] = `${tokens[tokens.length - 1]}+${drumLabel}`;
              if (concertTokens.length > 0) {
                concertTokens[concertTokens.length - 1] = `${concertTokens[concertTokens.length - 1]}+${staffPosLabel}`;
              }
            } else {
              tokens.push(`${drumLabel}${durShort ? `(${durShort}${dotMark})` : ''}`);
              concertTokens.push(`${staffPosLabel}${durShort ? `(${durShort}${dotMark})` : ''}`);
            }
            continue;
          }

          const step = n.querySelector('pitch > step')?.textContent?.trim() || '?';
          const alterRaw = n.querySelector('pitch > alter')?.textContent?.trim();
          const alter = alterRaw ? parseInt(alterRaw, 10) : 0;
          const acc = alter === 1 ? '♯' : alter === -1 ? '♭' : alter === 2 ? '𝄪' : alter === -2 ? '𝄫' : '';
          const octaveStr = n.querySelector('pitch > octave')?.textContent?.trim() || '';
          const octaveNum = octaveStr !== '' ? parseInt(octaveStr, 10) : NaN;
          const pitchText = `${step}${acc}${octaveStr}`;

          let concertPitchText = pitchText;
          if (isTransposing && step !== '?' && Number.isFinite(octaveNum)) {
            const c = transposeWrittenPitchToConcert(
              step,
              alter,
              octaveNum,
              activeTrDiatonic,
              activeTrChromatic,
              activeTrOctave
            );
            const cAcc =
              c.alter === 1 ? '♯' : c.alter === -1 ? '♭' : c.alter === 2 ? '𝄪' : c.alter === -2 ? '𝄫' : '';
            concertPitchText = `${c.step}${cAcc}${c.octave}`;
          }

          if (isChord && tokens.length > 0) {
            tokens[tokens.length - 1] = `${tokens[tokens.length - 1]}+${pitchText}`;
            if (isTransposing && concertTokens.length > 0) {
              concertTokens[concertTokens.length - 1] = `${concertTokens[concertTokens.length - 1]}+${concertPitchText}`;
            }
          } else {
            tokens.push(`${pitchText}${durShort ? `(${durShort}${dotMark})` : ''}`);
            if (isTransposing) {
              concertTokens.push(`${concertPitchText}${durShort ? `(${durShort}${dotMark})` : ''}`);
            }
          }
        }
      }

      const actualBeats =
        activeDivisions > 0 ? (voice1DurSum / activeDivisions) * (activeBeatType / 4) : 0;
      const isBalanced = Math.abs(actualBeats - activeBeats) < 0.015;

      measures.push({
        number: num,
        tokens,
        concertTokens: isTransposing || isUnpitched ? concertTokens : undefined,
        actualBeats,
        expectedBeats: activeBeats,
        timeSignature: `${activeBeats}/${activeBeatType}`,
        isBalanced,
      });
    }

    return {
      partCount: Math.max(parts.length, measureNodes.length > 0 ? 1 : 0),
      measureCount: measureNodes.length,
      noteCount,
      restCount,
      partName,
      workTitle,
      parts: partMetas,
      clefLabel,
      keyLabel,
      timeSignature,
      transposeLabel,
      transpose: {
        diatonic: trDiatonic,
        chromatic: trChromatic,
        octaveChange: trOctave,
      },
      isUnpitched,
      percussionPresetId: resolvedPercPresetId,
      measures,
    };
  } catch {
    return fallback;
  }
}

export function triggerMusicXmlDownload(xmlText: string, filename: string): void {
  const safeName = filename.endsWith('.musicxml') ? filename : `${filename}.musicxml`;
  const blob = new Blob([xmlText], { type: 'application/vnd.recordare.musicxml+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
