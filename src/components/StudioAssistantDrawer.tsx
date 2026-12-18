/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useRef, useState } from 'react';
import { ArrowUp, Loader2, Terminal, Trash2, X } from 'lucide-react';

export interface StudioAssistantAction {
  type:
    | 'SET_PROJECT_METADATA'
    | 'SET_CONCERT_KEY'
    | 'UPDATE_PART'
    | 'EDIT_MEASURE_NOTES'
    | 'SET_INCLUDED_PAGES'
    | 'SET_ACTIVE_STAGE'
    | 'SELECT_PART'
    | 'RUN_PROCESS'
    | 'EXPORT_FILE'
    | 'SET_OWNER_LOCK'
    | 'MANAGE_SAVED_PROJECT'
    | 'UPDATE_SOLO_OPTIONS';
  title?: string;
  composer?: string;
  ensembleType?: string;
  timeSignature?: string;
  concertFifths?: number;
  staveIndex?: number;
  name?: string;
  shortName?: string;
  section?: string;
  clef?: string;
  transposition?: string;
  percussionPreset?: string;
  targetMode?: string;
  measureNumber?: string;
  noteTokens?: string;
  startPage?: number;
  endPage?: number;
  pages?: number[];
  appMode?: string;
  activeStage?: string;
  pageNumber?: number;
  process?: string;
  format?: string;
  locked?: boolean;
  operation?: string;
  projectId?: string;
  titleQuery?: string;
  detectTitle?: boolean;
  largePage?: boolean;
  runRhythmCheck?: boolean;
  metronomeBpm?: string;
  tempoBpm?: string;
}

export interface StudioActionReceipt {
  ok: boolean;
  summary: string;
}

export interface StudioAssistantMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  timestamp: number;
  receipts?: StudioActionReceipt[];
}

export interface StudioAssistantDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  contextSnapshot: Record<string, any>;
  contextSummaryLine: string;
  onExecuteActions: (actions: StudioAssistantAction[]) => Promise<StudioActionReceipt[]>;
}

const QUICK_PROMPTS: Array<{ label: string; prompt: string }> = [
  {
    label: 'Summarize active score',
    prompt: 'Summarize the currently loaded project, selected pages, and transcribed parts.',
  },
  {
    label: 'Set Concert Key',
    prompt: 'Change the score Concert Key to Eb Major (-3 fifths).',
  },
  {
    label: 'Sync grid to all pages',
    prompt: 'Sync the current page stave and barline grid across all selected pages.',
  },
  {
    label: 'Transcribe selected part',
    prompt: 'Run homr transcription on the currently selected part.',
  },
  {
    label: 'Export .ptra archive',
    prompt: 'Export the active project as a .ptra archive file.',
  },
];

export const StudioAssistantDrawer: React.FC<StudioAssistantDrawerProps> = ({
  isOpen,
  onClose,
  contextSnapshot,
  contextSummaryLine,
  onExecuteActions,
}) => {
  const [messages, setMessages] = useState<StudioAssistantMessage[]>([
    {
      id: 'welcome-desk',
      role: 'assistant',
      text: 'Studio Desk ready. State an edit to project metadata, instrument staves, measure notes, pipeline processes, or file exports.',
      timestamp: Date.now(),
    },
  ]);
  const [input, setInput] = useState<string>('');
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const logEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (isOpen) {
      window.setTimeout(() => {
        inputRef.current?.focus();
      }, 40);
    }
  }, [isOpen]);

  useEffect(() => {
    if (isOpen) {
      logEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages, isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  // Completely unmounted when not selected — zero visual footprint
  if (!isOpen) {
    return null;
  }

  const handleSubmit = async (explicitPrompt?: string) => {
    const promptToSend = (explicitPrompt ?? input).trim();
    if (!promptToSend || isSubmitting) return;

    const userMsg: StudioAssistantMessage = {
      id: `u-${Date.now()}`,
      role: 'user',
      text: promptToSend,
      timestamp: Date.now(),
    };

    const nextHistory = [...messages, userMsg];
    setMessages(nextHistory);
    if (explicitPrompt === undefined) {
      setInput('');
    }
    setIsSubmitting(true);
    setErrorText(null);

    try {
      const resp = await fetch('/api/studio-assistant', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: promptToSend,
          history: nextHistory.slice(-8).map((m) => ({
            role: m.role,
            text: m.text,
          })),
          context: contextSnapshot,
        }),
      });

      const raw = await resp.text();
      let data: any = {};
      try {
        data = raw ? JSON.parse(raw) : {};
      } catch {
        throw new Error(`Unexpected response from server (HTTP ${resp.status}).`);
      }

      if (!resp.ok) {
        throw new Error(data?.message || `Studio Desk request failed (HTTP ${resp.status}).`);
      }

      const actions: StudioAssistantAction[] = Array.isArray(data.actions) ? data.actions : [];
      const receipts = actions.length > 0 ? await onExecuteActions(actions) : [];

      const assistantMsg: StudioAssistantMessage = {
        id: `a-${Date.now()}`,
        role: 'assistant',
        text: String(data.reply || 'Done.'),
        timestamp: Date.now(),
        receipts,
      };
      setMessages((prev) => [...prev, assistantMsg]);
    } catch (err: any) {
      setErrorText(err?.message || 'Could not complete Studio Desk command.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleClearLog = () => {
    setMessages([
      {
        id: `reset-${Date.now()}`,
        role: 'assistant',
        text: 'Log cleared. Ready for project, file, or process instructions.',
        timestamp: Date.now(),
      },
    ]);
    setErrorText(null);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <aside
        aria-label="Partitura Studio Desk Assistant"
        onClick={(e) => e.stopPropagation()}
        className="md3-drawer w-full max-w-[440px] h-full flex flex-col justify-between text-neutral-100"
      >
        {/* Top Console Header */}
        <div className="px-4 py-3 border-b border-neutral-800 bg-black flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-6 h-6 rounded bg-neutral-900 border border-neutral-800 flex items-center justify-center shrink-0">
              <Terminal className="w-3.5 h-3.5 text-amber-400/90" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="text-xs font-mono font-semibold tracking-[0.1em] uppercase text-neutral-100">
                  Studio Desk
                </h2>
                <span className="text-[10px] font-mono text-neutral-500">
                  ON-CALL OPERATOR
                </span>
              </div>
              <p className="text-[11px] font-mono text-neutral-400 truncate mt-0.5">
                {contextSummaryLine}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={handleClearLog}
              title="Clear console log"
              className="p-1.5 text-neutral-500 hover:text-neutral-200 hover:bg-neutral-900 rounded transition-colors cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={onClose}
              title="Close Studio Desk (Esc)"
              className="p-1.5 text-neutral-400 hover:text-neutral-100 hover:bg-neutral-900 rounded transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Monospace Capability Bar */}
        <div className="px-4 py-2 border-b border-neutral-800/80 bg-neutral-950 text-[11px] font-mono text-neutral-400 flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-neutral-500">SCOPE:</span>
          <span>Metadata</span>
          <span className="text-neutral-700">·</span>
          <span>Staves &amp; Keys</span>
          <span className="text-neutral-700">·</span>
          <span>Measure Notes</span>
          <span className="text-neutral-700">·</span>
          <span>homr Jobs</span>
          <span className="text-neutral-700">·</span>
          <span>.ptra / XML / MIDI</span>
        </div>

        {/* Message & Action Receipt Log */}
        <div className="flex-1 overflow-y-auto p-4 space-y-3 bg-black/50">
          {messages.map((msg) => (
            <div
              key={msg.id}
              className={`border rounded-lg p-3 text-xs leading-relaxed ${
                msg.role === 'user'
                  ? 'bg-neutral-900/90 border-neutral-800 text-neutral-100 ml-6'
                  : 'bg-neutral-950 border-neutral-800/90 text-neutral-300 mr-2'
              }`}
            >
              <div className="flex items-center justify-between gap-2 mb-1 text-[10px] font-mono uppercase tracking-wider text-neutral-500">
                <span>{msg.role === 'user' ? 'Operator Request' : 'Studio Desk'}</span>
                <span>
                  {new Date(msg.timestamp).toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </span>
              </div>
              <p className="whitespace-pre-wrap break-words text-neutral-200">{msg.text}</p>

              {msg.receipts && msg.receipts.length > 0 && (
                <div className="mt-2.5 pt-2 border-t border-neutral-800/80 space-y-1">
                  {msg.receipts.map((rc, idx) => (
                    <div
                      key={`${msg.id}-rc-${idx}`}
                      className={`text-[11px] font-mono flex items-start gap-1.5 ${
                        rc.ok ? 'text-emerald-300' : 'text-rose-300'
                      }`}
                    >
                      <span className="shrink-0">
                        {rc.ok ? '[APPLIED]' : '[SKIPPED]'}
                      </span>
                      <span className="break-words">{rc.summary}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}

          {isSubmitting && (
            <div className="border border-neutral-800 bg-neutral-950 rounded-lg p-3 text-xs text-neutral-400 font-mono flex items-center gap-2">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400 shrink-0" />
              <span>Executing command...</span>
            </div>
          )}

          {errorText && (
            <div className="border border-rose-500/40 bg-rose-500/10 rounded-lg p-3 text-xs text-rose-200 font-mono">
              [ERROR] {errorText}
            </div>
          )}

          <div ref={logEndRef} />
        </div>

        {/* Understated Quick Command Presets + Input Console */}
        <div className="p-3.5 border-t border-neutral-800 bg-black space-y-2.5">
          <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
            {QUICK_PROMPTS.map((q) => (
              <button
                key={q.label}
                type="button"
                disabled={isSubmitting}
                onClick={() => setInput(q.prompt)}
                className="md3-btn-outlined px-2.5 py-1 text-[11px] font-mono text-neutral-300 hover:text-neutral-100 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-45"
              >
                {q.label}
              </button>
            ))}
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleSubmit();
            }}
            className="flex items-end gap-2"
          >
            <textarea
              ref={inputRef}
              rows={2}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
              placeholder="Instruct Studio Desk (e.g. 'Change Stave 2 to Clarinet in A', 'Set M.1 notes to C4(q) D4(q) E4(h)', 'Export .ptra')..."
              className="flex-1 px-3 py-2 text-xs bg-neutral-950 border border-neutral-800 rounded-lg text-neutral-100 placeholder:text-neutral-500 focus:outline-none focus:border-amber-400/80 resize-none font-sans"
            />
            <button
              type="submit"
              disabled={isSubmitting || !input.trim()}
              title="Run instruction (Enter)"
              className="md3-btn-filled px-3.5 py-2.5 text-xs font-mono font-semibold inline-flex items-center justify-center gap-1 shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <ArrowUp className="w-3.5 h-3.5" />
              <span>Run</span>
            </button>
          </form>
        </div>
      </aside>
    </div>
  );
};
