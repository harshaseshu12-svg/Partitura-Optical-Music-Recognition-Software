/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Compiles any MusicXML (<score-partwise>) document into a Standard MIDI File (SMF Format 1).
 * Supports multi-part orchestral scores, General MIDI instrument patch mapping,
 * sounding-pitch <transpose> conversion, ties, chords, multiple voices (<backup>/<forward>),
 * tempo, time signature, and key signature meta-events.
 */

import { normalizeFifths, transposeDeltaFifths } from './keyTransposition';
import {
  getPercussionPresetById,
  inferPercussionPresetId,
  resolvePercussionVoiceForCoordinate,
} from './percussionDrumMaps';

const TICKS_PER_QUARTER = 480;

const STEP_TO_SEMITONE: Record<string, number> = {
  C: 0,
  D: 2,
  E: 4,
  F: 5,
  G: 7,
  A: 9,
  B: 11,
};

interface GmInstrumentMapping {
  program: number; // 0-127
  isPercussion: boolean;
}

function inferGeneralMidiProgram(partName: string): GmInstrumentMapping {
  const n = partName.toLowerCase();

  // Unpitched percussion -> MIDI channel 10 (index 9)
  if (
    /\b(snare|bass drum|cymbal|triangle|tam-tam|tambourine|woodblock|percussion|perc\.?|drum kit|drums|crash|hi-hat|tom)\b/.test(
      n
    ) &&
    !/\b(timpani|glockenspiel|xylophone|vibraphone|marimba|chimes|tubular|celesta|mallet)\b/.test(n)
  ) {
    return { program: 0, isPercussion: true };
  }

  // Woodwinds
  if (/\b(piccolo|picc)\b/.test(n)) return { program: 72, isPercussion: false };
  if (/\b(flute|flauto|fl\.)\b/.test(n)) return { program: 73, isPercussion: false };
  if (/\b(english horn|cor anglais)\b/.test(n)) return { program: 69, isPercussion: false };
  if (/\b(oboe|ob\.)\b/.test(n)) return { program: 68, isPercussion: false };
  if (/\b(bassoon|fagotto|bsn|contrabassoon)\b/.test(n)) return { program: 70, isPercussion: false };
  if (/\b(clarinet|cl\.)\b/.test(n)) return { program: 71, isPercussion: false };
  if (/\b(soprano\s*sax(?:ophone)?s?|s\.?\s*sax\.?)\b/.test(n)) return { program: 64, isPercussion: false };
  if (/\b(tenor\s*sax(?:ophone)?s?|t\.?\s*sax\.?)\b/.test(n)) return { program: 66, isPercussion: false };
  if (/\b(baritone\s*sax(?:ophone)?s?|bari\.?\s*sax(?:ophone)?s?|b\.?\s*sax\.?)\b/.test(n)) return { program: 67, isPercussion: false };
  if (/\b(sax(?:ophone)?s?|sax\.)\b/.test(n)) return { program: 65, isPercussion: false };

  // Brass
  if (/\b(french horn|horn|corno|hn\.)\b/.test(n)) return { program: 60, isPercussion: false };
  if (/\b(trumpet|tromba|tpt|cornet|flugelhorn)\b/.test(n)) return { program: 56, isPercussion: false };
  if (/\b(trombone|tbn)\b/.test(n)) return { program: 57, isPercussion: false };
  if (/\b(tuba|euphonium|baritone horn|sousaphone)\b/.test(n)) return { program: 58, isPercussion: false };

  // Pitched Percussion / Keyboards / Plucked
  if (/\b(timpani|timp)\b/.test(n)) return { program: 47, isPercussion: false };
  if (/\b(glockenspiel|bells)\b/.test(n)) return { program: 9, isPercussion: false };
  if (/\b(vibraphone|vibes)\b/.test(n)) return { program: 11, isPercussion: false };
  if (/\b(marimba)\b/.test(n)) return { program: 12, isPercussion: false };
  if (/\b(xylophone)\b/.test(n)) return { program: 13, isPercussion: false };
  if (/\b(tubular|chimes)\b/.test(n)) return { program: 14, isPercussion: false };
  if (/\b(celesta)\b/.test(n)) return { program: 8, isPercussion: false };
  if (/\b(harpsichord)\b/.test(n)) return { program: 6, isPercussion: false };
  if (/\b(organ)\b/.test(n)) return { program: 19, isPercussion: false };
  if (/\b(harp|arpa)\b/.test(n)) return { program: 46, isPercussion: false };
  if (/\b(guitar)\b/.test(n)) return { program: 24, isPercussion: false };
  if (/\b(piano|pno|klavier)\b/.test(n)) return { program: 0, isPercussion: false };

  // Strings
  if (/\b(violin|violino|vln)\b/.test(n)) return { program: 40, isPercussion: false };
  if (/\b(viola|vla)\b/.test(n)) return { program: 41, isPercussion: false };
  if (/\b(cello|violoncello|vc\.)\b/.test(n)) return { program: 42, isPercussion: false };
  if (/\b(double bass|contrabass|contrabasso|string bass|d\.b\.|cb\.)\b/.test(n)) {
    return { program: 43, isPercussion: false };
  }

  // Vocal / Choir
  if (/\b(soprano|alto|tenor|baritone|bass|choir|chorus|voice|vocal)\b/.test(n)) {
    return { program: 52, isPercussion: false };
  }

  return { program: 0, isPercussion: false };
}

function encodeVlq(value: number): number[] {
  let v = Math.max(0, Math.round(value));
  const bytes: number[] = [v & 0x7f];
  v >>= 7;
  while (v > 0) {
    bytes.push((v & 0x7f) | 0x80);
    v >>= 7;
  }
  bytes.reverse();
  return bytes;
}

function encodeAscii(str: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    out.push(code <= 0x7f ? code : 0x3f);
  }
  return out;
}

function uint16BE(val: number): number[] {
  return [(val >> 8) & 0xff, val & 0xff];
}

function uint32BE(val: number): number[] {
  return [(val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff];
}

interface RawMidiEvent {
  tick: number;
  order: number; // tie-break priority at identical tick (meta < program < note-off < note-on)
  bytes: number[];
}

function buildTrackChunk(events: RawMidiEvent[]): Uint8Array {
  const sorted = [...events].sort((a, b) => a.tick - b.tick || a.order - b.order);
  const body: number[] = [];
  let prevTick = 0;

  for (const ev of sorted) {
    const delta = Math.max(0, Math.round(ev.tick) - prevTick);
    prevTick = Math.max(prevTick, Math.round(ev.tick));
    body.push(...encodeVlq(delta), ...ev.bytes);
  }

  // End of Track meta-event
  body.push(0x00, 0xff, 0x2f, 0x00);

  const chunk = new Uint8Array(8 + body.length);
  chunk.set([0x4d, 0x54, 0x72, 0x6b], 0); // "MTrk"
  chunk.set(uint32BE(body.length), 4);
  chunk.set(body, 8);
  return chunk;
}

function getDirectText(parent: Element, tagName: string): string | null {
  for (let i = 0; i < parent.children.length; i++) {
    const child = parent.children[i];
    if (child.tagName === tagName) {
      return child.textContent?.trim() ?? null;
    }
  }
  return null;
}

function extractInitialTempoBpm(doc: Document): number {
  const soundEls = Array.from(doc.getElementsByTagName('sound'));
  for (const el of soundEls) {
    const t = el.getAttribute('tempo');
    if (t) {
      const bpm = Number(t);
      if (Number.isFinite(bpm) && bpm >= 20 && bpm <= 300) return bpm;
    }
  }
  const perMinEl = doc.getElementsByTagName('per-minute')[0];
  if (perMinEl?.textContent) {
    const bpm = Number(perMinEl.textContent.trim());
    if (Number.isFinite(bpm) && bpm >= 20 && bpm <= 300) return bpm;
  }
  return 100;
}

export function musicXmlToMidiBytes(xml: string): Uint8Array {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xml, 'application/xml');
  const parseError = doc.getElementsByTagName('parsererror')[0];
  if (parseError) {
    throw new Error('Could not parse MusicXML document for MIDI export.');
  }

  // Map part IDs to display names and parse 1-based <midi-unpitched> mappings on <score-part>
  const partNameById = new Map<string, string>();
  const unpitchedPartIds = new Set<string>();
  const gmPitchByInstrumentId = new Map<string, number>();

  const scoreParts = Array.from(doc.getElementsByTagName('score-part'));
  for (const sp of scoreParts) {
    const id = sp.getAttribute('id') || '';
    const name = getDirectText(sp, 'part-name') || id || 'Part';
    if (id) partNameById.set(id, name);

    const midiInsts = Array.from(sp.getElementsByTagName('midi-instrument'));
    for (const mi of midiInsts) {
      const instId = mi.getAttribute('id') || '';
      const chRaw = Number(getDirectText(mi, 'midi-channel') || '0');
      const unpitchedRaw = getDirectText(mi, 'midi-unpitched');
      if (chRaw === 10 && id) {
        unpitchedPartIds.add(id);
      }
      if (unpitchedRaw !== null && unpitchedRaw !== '') {
        const xmlMidiUnpitched = Number(unpitchedRaw);
        if (Number.isFinite(xmlMidiUnpitched) && xmlMidiUnpitched >= 1) {
          // MusicXML 3.1 <midi-unpitched> is 1-based (1..128) -> Standard 0-based General MIDI is xmlMidiUnpitched - 1
          const gmPitch = Math.max(0, Math.min(127, Math.round(xmlMidiUnpitched) - 1));
          if (instId) gmPitchByInstrumentId.set(instId, gmPitch);
          if (id) unpitchedPartIds.add(id);
        }
      }
    }
  }

  const parts = Array.from(doc.getElementsByTagName('part'));
  if (parts.length === 0) {
    throw new Error('MusicXML contains no musical parts to export as MIDI.');
  }

  const workTitle =
    doc.getElementsByTagName('work-title')[0]?.textContent?.trim() ||
    doc.getElementsByTagName('movement-title')[0]?.textContent?.trim() ||
    'Partitura Score';

  // Track 0: Conductor track (title, tempo, time signatures, key signatures)
  const conductorEvents: RawMidiEvent[] = [];
  const titleBytes = encodeAscii(workTitle.slice(0, 80));
  conductorEvents.push({
    tick: 0,
    order: 0,
    bytes: [0xff, 0x03, ...encodeVlq(titleBytes.length), ...titleBytes],
  });

  const initialBpm = extractInitialTempoBpm(doc);
  const initialUsecPerQuarter = Math.round(60_000_000 / initialBpm);
  conductorEvents.push({
    tick: 0,
    order: 1,
    bytes: [
      0xff,
      0x51,
      0x03,
      (initialUsecPerQuarter >> 16) & 0xff,
      (initialUsecPerQuarter >> 8) & 0xff,
      initialUsecPerQuarter & 0xff,
    ],
  });

  // Track conductor time/key/tempo changes from part 0
  const firstPartMeasures = Array.from(parts[0].children).filter((c) => c.tagName === 'measure');
  {
    let activeDivisions = 4;
    let activeBeats = 4;
    let activeBeatType = 4;
    let measureStartTick = 0;

    for (const mEl of firstPartMeasures) {
      const attrs = Array.from(mEl.children).filter((c) => c.tagName === 'attributes');
      for (const attr of attrs) {
        const divText = getDirectText(attr, 'divisions');
        if (divText) {
          const parsed = Number(divText);
          if (Number.isFinite(parsed) && parsed > 0) activeDivisions = parsed;
        }
        const timeEl = attr.getElementsByTagName('time')[0];
        if (timeEl) {
          const b = Number(getDirectText(timeEl, 'beats') || '4');
          const bt = Number(getDirectText(timeEl, 'beat-type') || '4');
          if (Number.isFinite(b) && b > 0 && Number.isFinite(bt) && bt > 0) {
            activeBeats = b;
            activeBeatType = bt;
            const denomPower = Math.max(0, Math.min(7, Math.round(Math.log2(bt))));
            conductorEvents.push({
              tick: measureStartTick,
              order: 2,
              bytes: [0xff, 0x58, 0x04, b & 0xff, denomPower & 0xff, 24, 8],
            });
          }
        }
        const keyEl = attr.getElementsByTagName('key')[0];
        if (keyEl) {
          const writtenFifths = Number(getDirectText(keyEl, 'fifths') || '0');
          const modeText = (getDirectText(keyEl, 'mode') || 'major').toLowerCase();
          if (Number.isFinite(writtenFifths)) {
            const trEl = attr.getElementsByTagName('transpose')[0];
            const trDiat = trEl ? Number(getDirectText(trEl, 'diatonic') || '0') : 0;
            const trChrom = trEl ? Number(getDirectText(trEl, 'chromatic') || '0') : 0;
            const concertFifths = normalizeFifths(
              writtenFifths +
                transposeDeltaFifths(
                  Number.isFinite(trDiat) ? trDiat : 0,
                  Number.isFinite(trChrom) ? trChrom : 0
                )
            );
            const sf = ((Math.max(-7, Math.min(7, Math.round(concertFifths))) & 0xff) + 256) & 0xff;
            const mi = modeText === 'minor' ? 1 : 0;
            conductorEvents.push({
              tick: measureStartTick,
              order: 3,
              bytes: [0xff, 0x59, 0x02, sf, mi],
            });
          }
        }
      }

      // Check for mid-piece tempo changes in directions/sound
      const soundEls = Array.from(mEl.getElementsByTagName('sound'));
      for (const sEl of soundEls) {
        const t = sEl.getAttribute('tempo');
        if (t && measureStartTick > 0) {
          const bpm = Number(t);
          if (Number.isFinite(bpm) && bpm >= 20 && bpm <= 300) {
            const usec = Math.round(60_000_000 / bpm);
            conductorEvents.push({
              tick: measureStartTick,
              order: 1,
              bytes: [0xff, 0x51, 0x03, (usec >> 16) & 0xff, (usec >> 8) & 0xff, usec & 0xff],
            });
          }
        }
      }

      // Advance measureStartTick by the longest cursor advancement or nominal measure duration
      let cursorDiv = 0;
      let maxCursorDiv = 0;
      for (let i = 0; i < mEl.children.length; i++) {
        const child = mEl.children[i];
        if (child.tagName === 'note') {
          if (child.getElementsByTagName('grace').length > 0) continue;
          if (child.getElementsByTagName('chord').length > 0) continue;
          const dur = Number(getDirectText(child, 'duration') || '0');
          if (Number.isFinite(dur) && dur > 0) {
            cursorDiv += dur;
            if (cursorDiv > maxCursorDiv) maxCursorDiv = cursorDiv;
          }
        } else if (child.tagName === 'backup') {
          const dur = Number(getDirectText(child, 'duration') || '0');
          if (Number.isFinite(dur) && dur > 0) cursorDiv = Math.max(0, cursorDiv - dur);
        } else if (child.tagName === 'forward') {
          const dur = Number(getDirectText(child, 'duration') || '0');
          if (Number.isFinite(dur) && dur > 0) {
            cursorDiv += dur;
            if (cursorDiv > maxCursorDiv) maxCursorDiv = cursorDiv;
          }
        }
      }

      const nominalDiv = (activeDivisions * 4 * activeBeats) / Math.max(1, activeBeatType);
      const stepDiv = maxCursorDiv > 0 ? maxCursorDiv : nominalDiv;
      measureStartTick += Math.round((stepDiv * TICKS_PER_QUARTER) / Math.max(1, activeDivisions));
    }
  }

  const tracks: Uint8Array[] = [buildTrackChunk(conductorEvents)];

  // Allocate MIDI channels (skipping channel 9 for pitched parts)
  const pitchedChannels = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15];
  let pitchedCursor = 0;

  for (let pIdx = 0; pIdx < parts.length; pIdx++) {
    const partEl = parts[pIdx];
    const partId = partEl.getAttribute('id') || `P${pIdx + 1}`;
    const partName = partNameById.get(partId) || `Part ${pIdx + 1}`;
    const gm = inferGeneralMidiProgram(partName);
    const hasPercClef =
      partEl.querySelector('clef > sign')?.textContent?.trim().toLowerCase() === 'percussion';
    const hasUnpitchedNotes = partEl.getElementsByTagName('unpitched').length > 0;
    const isPercussionPart =
      gm.isPercussion || unpitchedPartIds.has(partId) || hasPercClef || hasUnpitchedNotes;
    const fallbackPercPreset = isPercussionPart
      ? getPercussionPresetById(inferPercussionPresetId({ name: partName }))
      : null;

    const channel = isPercussionPart
      ? 9
      : pitchedChannels[pitchedCursor++ % pitchedChannels.length];

    const trackEvents: RawMidiEvent[] = [];
    const nameBytes = encodeAscii(partName.slice(0, 64));
    trackEvents.push({
      tick: 0,
      order: 0,
      bytes: [0xff, 0x03, ...encodeVlq(nameBytes.length), ...nameBytes],
    });
    if (!isPercussionPart) {
      trackEvents.push({
        tick: 0,
        order: 1,
        bytes: [0xc0 | channel, gm.program & 0x7f],
      });
    }

    let activeDivisions = 4;
    let activeBeats = 4;
    let activeBeatType = 4;
    let transposeSemitones = 0;
    let measureStartTick = 0;

    // Active tied notes keyed by `${voice}:${midiNote}` -> pending note start tick
    const activeTies = new Map<string, { startTick: number; endTick: number; velocity: number }>();

    const measures = Array.from(partEl.children).filter((c) => c.tagName === 'measure');
    for (const mEl of measures) {
      let cursorDiv = 0;
      let maxCursorDiv = 0;
      let lastNoteStartDiv = 0;

      for (let i = 0; i < mEl.children.length; i++) {
        const child = mEl.children[i];

        if (child.tagName === 'attributes') {
          const divText = getDirectText(child, 'divisions');
          if (divText) {
            const parsed = Number(divText);
            if (Number.isFinite(parsed) && parsed > 0) activeDivisions = parsed;
          }
          const timeEl = child.getElementsByTagName('time')[0];
          if (timeEl) {
            const b = Number(getDirectText(timeEl, 'beats') || '4');
            const bt = Number(getDirectText(timeEl, 'beat-type') || '4');
            if (Number.isFinite(b) && b > 0 && Number.isFinite(bt) && bt > 0) {
              activeBeats = b;
              activeBeatType = bt;
            }
          }
          const trEl = child.getElementsByTagName('transpose')[0];
          if (trEl) {
            const chrom = Number(getDirectText(trEl, 'chromatic') || '0');
            const octChg = Number(getDirectText(trEl, 'octave-change') || '0');
            transposeSemitones =
              (Number.isFinite(chrom) ? chrom : 0) + (Number.isFinite(octChg) ? octChg * 12 : 0);
          }
          continue;
        }

        if (child.tagName === 'backup') {
          const dur = Number(getDirectText(child, 'duration') || '0');
          if (Number.isFinite(dur) && dur > 0) {
            cursorDiv = Math.max(0, cursorDiv - dur);
          }
          continue;
        }

        if (child.tagName === 'forward') {
          const dur = Number(getDirectText(child, 'duration') || '0');
          if (Number.isFinite(dur) && dur > 0) {
            cursorDiv += dur;
            if (cursorDiv > maxCursorDiv) maxCursorDiv = cursorDiv;
          }
          continue;
        }

        if (child.tagName !== 'note') continue;

        const isGrace = child.getElementsByTagName('grace').length > 0;
        const isChord = child.getElementsByTagName('chord').length > 0;
        const isRest = child.getElementsByTagName('rest').length > 0;
        const durDiv = Number(getDirectText(child, 'duration') || '0');

        const noteStartDiv = isChord ? lastNoteStartDiv : cursorDiv;
        if (!isChord && !isGrace) {
          lastNoteStartDiv = cursorDiv;
          if (Number.isFinite(durDiv) && durDiv > 0) {
            cursorDiv += durDiv;
            if (cursorDiv > maxCursorDiv) maxCursorDiv = cursorDiv;
          }
        }

        if (isRest) continue;

        const ticksPerDiv = TICKS_PER_QUARTER / Math.max(1, activeDivisions);
        const startTick = measureStartTick + Math.round(noteStartDiv * ticksPerDiv);
        const durTicks = isGrace
          ? Math.round(TICKS_PER_QUARTER / 8)
          : Math.max(15, Math.round(Math.max(1, durDiv) * ticksPerDiv));
        const endTick = startTick + durTicks;

        let midiPitch = 60;
        if (isPercussionPart) {
          const instId = child.getElementsByTagName('instrument')[0]?.getAttribute('id') || '';
          if (instId && gmPitchByInstrumentId.has(instId)) {
            midiPitch = gmPitchByInstrumentId.get(instId)!;
          } else {
            const unpitchedEl = child.getElementsByTagName('unpitched')[0];
            if (unpitchedEl && fallbackPercPreset) {
              const ds = (getDirectText(unpitchedEl, 'display-step') || 'C').toUpperCase() as any;
              const doNum = Number(getDirectText(unpitchedEl, 'display-octave') || '5');
              const resolved = resolvePercussionVoiceForCoordinate(
                fallbackPercPreset,
                ds,
                Number.isFinite(doNum) ? doNum : 5
              );
              midiPitch = resolved.voice.gmMidiPitch;
            } else {
              midiPitch = fallbackPercPreset?.defaultVoice.gmMidiPitch ?? 38;
            }
          }
        } else {
          const pitchEl = child.getElementsByTagName('pitch')[0];
          if (!pitchEl) continue;
          const step = (getDirectText(pitchEl, 'step') || 'C').toUpperCase();
          const octave = Number(getDirectText(pitchEl, 'octave') || '4');
          const alter = Number(getDirectText(pitchEl, 'alter') || '0');
          const semi = STEP_TO_SEMITONE[step] ?? 0;
          midiPitch = (octave + 1) * 12 + semi + Math.round(alter) + transposeSemitones;
        }

        midiPitch = Math.max(0, Math.min(127, Math.round(midiPitch)));
        const voice = getDirectText(child, 'voice') || '1';
        const tieKey = `${voice}:${midiPitch}`;

        const tieEls = Array.from(child.getElementsByTagName('tie'));
        const hasTieStart = tieEls.some((t) => t.getAttribute('type') === 'start');
        const hasTieStop = tieEls.some((t) => t.getAttribute('type') === 'stop');

        const velocity = 82;

        if (hasTieStop && activeTies.has(tieKey)) {
          const existing = activeTies.get(tieKey)!;
          existing.endTick = Math.max(existing.endTick, endTick);
          if (!hasTieStart) {
            trackEvents.push({
              tick: existing.startTick,
              order: 10,
              bytes: [0x90 | channel, midiPitch, existing.velocity],
            });
            trackEvents.push({
              tick: Math.max(existing.startTick + 10, existing.endTick - 4),
              order: 5,
              bytes: [0x80 | channel, midiPitch, 0],
            });
            activeTies.delete(tieKey);
          }
        } else if (hasTieStart) {
          activeTies.set(tieKey, { startTick, endTick, velocity });
        } else {
          trackEvents.push({
            tick: startTick,
            order: 10,
            bytes: [0x90 | channel, midiPitch, velocity],
          });
          trackEvents.push({
            tick: Math.max(startTick + 10, endTick - 4),
            order: 5,
            bytes: [0x80 | channel, midiPitch, 0],
          });
        }
      }

      const nominalDiv = (activeDivisions * 4 * activeBeats) / Math.max(1, activeBeatType);
      const stepDiv = maxCursorDiv > 0 ? maxCursorDiv : nominalDiv;
      measureStartTick += Math.round((stepDiv * TICKS_PER_QUARTER) / Math.max(1, activeDivisions));
    }

    // Flush any unterminated ties
    for (const [tieKey, pending] of activeTies.entries()) {
      const midiPitch = Number(tieKey.split(':')[1]) || 60;
      trackEvents.push({
        tick: pending.startTick,
        order: 10,
        bytes: [0x90 | channel, midiPitch, pending.velocity],
      });
      trackEvents.push({
        tick: Math.max(pending.startTick + 10, pending.endTick - 4),
        order: 5,
        bytes: [0x80 | channel, midiPitch, 0],
      });
    }

    tracks.push(buildTrackChunk(trackEvents));
  }

  // Assemble SMF Format 1 Header ("MThd") + Track chunks
  const header = new Uint8Array(14);
  header.set([0x4d, 0x54, 0x68, 0x64], 0); // "MThd"
  header.set(uint32BE(6), 4);
  header.set(uint16BE(1), 8); // Format 1 (multi-track synchronous)
  header.set(uint16BE(tracks.length), 10);
  header.set(uint16BE(TICKS_PER_QUARTER), 12);

  const totalLen = header.length + tracks.reduce((acc, t) => acc + t.length, 0);
  const out = new Uint8Array(totalLen);
  out.set(header, 0);
  let offset = header.length;
  for (const t of tracks) {
    out.set(t, offset);
    offset += t.length;
  }
  return out;
}

export function triggerMidiDownload(xml: string, filename: string): void {
  const bytes = musicXmlToMidiBytes(xml);
  const midiName = filename.replace(/\.(musicxml|xml|mxl)$/i, '') + '.mid';
  const blob = new Blob([new Uint8Array(bytes)], { type: 'audio/midi' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = midiName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
