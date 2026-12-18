/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState } from 'react';
import { AlertCircle, Check, CheckCircle2, ChevronDown, ChevronRight, Pencil, X } from 'lucide-react';
import { formatBeatValue, MusicXmlMeasurePreview } from '../services/musicXmlSummary';
import { previewMeasureTextBeats } from '../services/musicXmlEditor';

export interface RhythmCheckEditItem {
  measure: number;
  summary: string;
}

export interface RhythmCheckSummary {
  edits: RhythmCheckEditItem[];
  warnings: RhythmCheckEditItem[];
  checkedMeasures: number;
  balancedMeasures: number;
}

interface EditableMeasureListProps {
  idPrefix: string;
  measures: MusicXmlMeasurePreview[];
  rhythmCheck?: RhythmCheckSummary;
  manualEditsCount?: number;
  maxHeightClass?: string;
  isTransposing?: boolean;
  isUnpitched?: boolean;
  percussionPresetId?: string;
  transposeLabel?: string;
  onSaveMeasureEdit: (measureNumber: string, editedText: string) => string | null;
}

export const EditableMeasureList: React.FC<EditableMeasureListProps> = ({
  idPrefix,
  measures,
  rhythmCheck,
  manualEditsCount = 0,
  maxHeightClass = 'max-h-56',
  isTransposing = false,
  isUnpitched = false,
  percussionPresetId,
  transposeLabel,
  onSaveMeasureEdit,
}) => {
  const [editingMeasureNum, setEditingMeasureNum] = useState<string | null>(null);
  const [draftText, setDraftText] = useState<string>('');
  const [draftError, setDraftError] = useState<string | null>(null);
  const [showAutoEdits, setShowAutoEdits] = useState<boolean>(false);
  const [pitchDisplayMode, setPitchDisplayMode] = useState<'written' | 'concert'>('written');

  const unbalancedMeasures = useMemo(
    () => measures.filter((m) => !m.isBalanced),
    [measures]
  );

  const autoEdits = rhythmCheck?.edits ?? [];

  const livePreview = useMemo(() => {
    if (!editingMeasureNum) return null;
    const target = measures.find((m) => m.number === editingMeasureNum);
    return previewMeasureTextBeats(
      draftText,
      target?.timeSignature || '4/4',
      percussionPresetId
    );
  }, [editingMeasureNum, draftText, measures, percussionPresetId]);

  const startEditing = (m: MusicXmlMeasurePreview) => {
    setEditingMeasureNum(m.number);
    setDraftText(m.tokens.join(' '));
    setDraftError(null);
  };

  const cancelEditing = () => {
    setEditingMeasureNum(null);
    setDraftText('');
    setDraftError(null);
  };

  const commitEditing = (measureNumber: string) => {
    const err = onSaveMeasureEdit(measureNumber, draftText);
    if (err) {
      setDraftError(err);
      return;
    }
    setEditingMeasureNum(null);
    setDraftText('');
    setDraftError(null);
  };

  if (measures.length === 0) return null;

  return (
    <div className="space-y-2">
      {/* Compact Final Rhythm Check & Edit Summary Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-lg md3-surface-low text-[11px] font-mono tabular-nums">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {unbalancedMeasures.length === 0 ? (
            <span className="inline-flex items-center gap-1.5 text-emerald-300">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
              <span>All {measures.length} measures balanced</span>
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-amber-300">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span>
                {measures.length - unbalancedMeasures.length}/{measures.length} balanced ·{' '}
                {unbalancedMeasures.length} to review
              </span>
            </span>
          )}

          {autoEdits.length > 0 && (
            <button
              type="button"
              onClick={() => setShowAutoEdits((prev) => !prev)}
              className="inline-flex items-center gap-1 text-sky-300 hover:text-sky-200 cursor-pointer"
            >
              {showAutoEdits ? (
                <ChevronDown className="w-3 h-3" />
              ) : (
                <ChevronRight className="w-3 h-3" />
              )}
              <span>
                {autoEdits.length} auto-{autoEdits.length === 1 ? 'fix' : 'fixes'} applied
              </span>
            </button>
          )}

          {manualEditsCount > 0 && (
            <span className="text-neutral-300">
              {manualEditsCount} manual {manualEditsCount === 1 ? 'edit' : 'edits'}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {(isTransposing || isUnpitched) && (
            <div
              className="md3-segmented-group inline-flex items-center text-[10px]"
              title={
                isUnpitched
                  ? `MuseScore percussion readout: ${transposeLabel || 'Unpitched'}`
                  : transposeLabel
                  ? `Part transposition: ${transposeLabel}`
                  : 'Toggle written vs concert sounding pitch'
              }
            >
              <button
                type="button"
                onClick={() => setPitchDisplayMode('written')}
                className={`md3-segmented-btn px-1.5 py-0.5 cursor-pointer whitespace-nowrap shrink-0 ${
                  pitchDisplayMode === 'written'
                    ? 'md3-segmented-btn-active'
                    : 'text-neutral-400 hover:text-neutral-200'
                }`}
              >
                {isUnpitched ? 'Drums' : 'Written'}
              </button>
              <button
                type="button"
                onClick={() => setPitchDisplayMode('concert')}
                className={`md3-segmented-btn px-1.5 py-0.5 cursor-pointer whitespace-nowrap shrink-0 ${
                  pitchDisplayMode === 'concert'
                    ? 'bg-sky-400/20 text-sky-200 font-semibold'
                    : 'text-neutral-400 hover:text-neutral-200'
                }`}
              >
                {isUnpitched ? 'Staff Pos' : 'Concert'}
              </button>
            </div>
          )}

          <span className="text-[10px] text-neutral-500">
            Click any measure to edit
            {isUnpitched
              ? ' (drum names or staff coords)'
              : isTransposing
              ? ' (written pitch)'
              : ' notes & durations'}
          </span>
        </div>
      </div>

      {/* Expandable list of final automatic beam/duration fixes applied */}
      {showAutoEdits && autoEdits.length > 0 && (
        <div className="px-3 py-2 rounded-lg bg-black border border-sky-500/25 space-y-1 text-[11px] font-mono">
          {autoEdits.map((ed, idx) => (
            <div key={`${idPrefix}-ae-${idx}`} className="flex items-baseline gap-2 text-neutral-300">
              <span className="text-sky-300 font-semibold shrink-0">M.{ed.measure}</span>
              <span>{ed.summary}</span>
            </div>
          ))}
        </div>
      )}

      {/* Editable per-measure note & pitch rows */}
      <div
        className={`${maxHeightClass} overflow-y-auto divide-y divide-neutral-800/60 border border-neutral-800/80 rounded-lg bg-black/70`}
      >
        {measures.map((m) => {
          const isEditing = editingMeasureNum === m.number;
          const beatText = `${formatBeatValue(m.actualBeats)}/${formatBeatValue(m.expectedBeats)}`;

          if (isEditing) {
            const previewBalanced =
              livePreview?.valid &&
              Math.abs(livePreview.actualBeats - livePreview.expectedBeats) < 0.015;

            return (
              <div
                key={`${idPrefix}-m-${m.number}`}
                className="px-3 py-2.5 bg-neutral-950 space-y-2"
              >
                <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
                  <span className="text-amber-300 font-semibold">
                    Editing M.{m.number} ({m.timeSignature})
                    {isUnpitched && transposeLabel
                      ? ` · ${transposeLabel}`
                      : isTransposing && transposeLabel
                      ? ` · Written (${transposeLabel})`
                      : ''}
                  </span>
                  {livePreview && (
                    <span
                      className={
                        !livePreview.valid
                          ? 'text-rose-300'
                          : previewBalanced
                          ? 'text-emerald-300'
                          : 'text-amber-300'
                      }
                    >
                      {livePreview.valid
                        ? `${formatBeatValue(livePreview.actualBeats)}/${formatBeatValue(
                            livePreview.expectedBeats
                          )} beats${previewBalanced ? ' ✓' : ''}`
                        : 'Syntax error'}
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={draftText}
                    autoFocus
                    onChange={(e) => {
                      setDraftText(e.target.value);
                      if (draftError) setDraftError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        commitEditing(m.number);
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        cancelEditing();
                      }
                    }}
                    placeholder={
                      isUnpitched
                        ? 'e.g. Snare(q) BD(8)+Crash(8) Tenor1(16) or C5(q) F4(8) rest(q)'
                        : 'e.g. C4(q) F#4(16) G4(16) Bb4(8.) rest(q)'
                    }
                    className="flex-1 min-w-[220px] px-2.5 py-1.5 text-xs font-mono text-neutral-100 bg-black border border-amber-400/50 rounded-md focus:outline-none focus:border-amber-400"
                  />
                  <button
                    type="button"
                    onClick={() => commitEditing(m.number)}
                    className="md3-btn-filled-emerald px-2.5 py-1.5 text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <Check className="w-3 h-3" />
                    <span>Save</span>
                  </button>
                  <button
                    type="button"
                    onClick={cancelEditing}
                    className="md3-btn-outlined px-2 py-1.5 text-[11px] font-medium text-neutral-300 inline-flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <X className="w-3 h-3" />
                    <span>Cancel</span>
                  </button>
                </div>

                {(draftError || (livePreview && !livePreview.valid && livePreview.error)) && (
                  <div className="text-[11px] text-rose-300 font-mono">
                    {draftError || livePreview?.error}
                  </div>
                )}

                <div className="text-[10px] font-mono text-neutral-500">
                  {isUnpitched
                    ? 'Drums: Snare, BD/Kick, Crash, Tri, Tamb, HH, Ride, Tenor1..4, Bass1..5 (or staff C5, F4, G5) · Durations: w, h, q, 8, 16, 32'
                    : 'Durations: w, h, q, 8, 16, 32, 64 (add . for dotted) · Rests: rest(q) or rest · Chords: C4(q)+E4+G4'}
                </div>
              </div>
            );
          }

          const shownTokens =
            (isTransposing || isUnpitched) &&
            pitchDisplayMode === 'concert' &&
            m.concertTokens
              ? m.concertTokens
              : m.tokens;

          return (
            <div
              key={`${idPrefix}-m-${m.number}`}
              onClick={() => startEditing(m)}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  startEditing(m);
                }
              }}
              className="group px-3 py-1.5 text-[11px] font-mono tabular-nums flex items-baseline justify-between gap-3 hover:bg-neutral-900/75 cursor-pointer transition-colors"
            >
              <div className="flex items-baseline gap-3 min-w-0">
                <span className="text-amber-300 font-semibold shrink-0">M.{m.number}</span>
                <span
                  className={`break-words ${
                    (isTransposing || isUnpitched) && pitchDisplayMode === 'concert'
                      ? 'text-sky-200'
                      : 'text-neutral-200'
                  }`}
                >
                  {shownTokens.length > 0 ? shownTokens.join('  ') : '(empty)'}
                </span>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <span
                  className={`text-[10px] ${
                    m.isBalanced ? 'text-emerald-400/80' : 'text-amber-300 font-semibold'
                  }`}
                >
                  {beatText}
                </span>
                <Pencil className="w-3 h-3 text-neutral-600 group-hover:text-amber-300 transition-colors" />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
