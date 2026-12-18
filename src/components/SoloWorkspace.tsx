/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Check,
  Download,
  FileCode2,
  FileUp,
  FolderArchive,
  FolderOpen,
  Loader2,
  Lock,
  Music,
  Plus,
  Square,
  Trash2,
  Unlock,
} from 'lucide-react';
import { renderPdfPagesForSolo } from '../services/pdf';
import {
  summarizeMusicXml,
  triggerMusicXmlDownload,
  MusicXmlSummary,
} from '../services/musicXmlSummary';
import { applyMeasureTextEdit } from '../services/musicXmlEditor';
import { normalizeMusicXmlAccidentals } from '../services/musicXmlPostProcess';
import { triggerMidiDownload } from '../services/musicXmlToMidi';
import { loadSoloDraft, saveSoloDraft, clearSoloDraft } from '../services/projectStorage';
import {
  exportSoloPtraArchive,
  importPtraArchive,
  PtraOwnerUser,
} from '../services/ptraArchive';
import { EditableMeasureList, RhythmCheckSummary } from './EditableMeasureList';

export interface SoloPageItem {
  id: string;
  label: string;
  sourceFileName: string;
  pageNumber: number;
  imageDataUrl: string;
  width: number;
  height: number;
  included: boolean;
}

export interface SoloHomrResult {
  filename: string;
  musicxml: string;
  pagesProcessed: number;
  elapsedMs: number;
  rhythmCheck?: RhythmCheckSummary;
  manualEditsCount: number;
}

export interface SoloAssistantBridge {
  getStateSummary: () => {
    totalPages: number;
    includedPagesCount: number;
    detectTitle: boolean;
    largePage: boolean;
    metronomeBpm: string;
    tempoBpm: string;
    runRhythmCheck: boolean;
    isTranscribing: boolean;
    lockPtraToOwner: boolean;
    hasResult: boolean;
    filename: string | null;
    measureCount: number;
    measuresPreview: Array<{ number: string; notes: string }>;
  };
  editMeasureNotes: (measureNumber: string, editedText: string) => string | null;
  updateOptions: (opts: {
    detectTitle?: boolean;
    largePage?: boolean;
    runRhythmCheck?: boolean;
    metronomeBpm?: string;
    tempoBpm?: string;
  }) => void;
  setOwnerLock: (locked: boolean) => boolean;
  runTranscription: () => Promise<boolean>;
  stopTranscription: () => Promise<void>;
  clearQueue: () => void;
  exportPtra: () => Promise<boolean>;
  exportXml: () => boolean;
  exportMidi: () => boolean;
}

interface SoloWorkspaceProps {
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  onSwitchToOrchestral: () => void;
  onTranscribingChange?: (running: boolean) => void;
  killSignal?: number;
  currentUser?: PtraOwnerUser | null;
  onRequestGoogleSignIn?: () => void;
  onImportOrchestralPtra?: (file: File) => void;
  externalDraftReloadSignal?: number;
  onRegisterAssistantBridge?: (bridge: SoloAssistantBridge | null) => void;
}

async function safeParseJson(
  resp: Response
): Promise<{ ok: boolean; status: number; data: any; isTransient?: boolean }> {
  const raw = await resp.text();
  try {
    return { ok: resp.ok, status: resp.status, data: raw ? JSON.parse(raw) : {} };
  } catch {
    const looksLikeHtml = /^\s*<!doctype|^\s*<html/i.test(raw);
    const isRateLimited = resp.status === 429 || /^\s*rate exceeded/i.test(raw);
    const isWarmupHtml =
      looksLikeHtml && (resp.status === 200 || resp.status === 502 || resp.status === 503 || resp.status === 504);
    const effectiveStatus = isRateLimited ? 429 : isWarmupHtml ? 503 : resp.status;
    const isTransient =
      effectiveStatus === 502 || effectiveStatus === 503 || effectiveStatus === 504;
    const message =
      effectiveStatus === 413
        ? 'The combined page images exceeded the 32 MB upload limit. Try fewer pages at once.'
        : effectiveStatus === 429
        ? 'Proxy rate limit reached. Retrying automatically...'
        : isTransient
        ? `The transcription server was temporarily unreachable (HTTP ${effectiveStatus}). Please try again.`
        : `Unexpected server response (HTTP ${resp.status}). Please try again.`;
    return {
      ok: false,
      status: effectiveStatus,
      isTransient,
      data: { message },
    };
  }
}

async function compressDataUrlForSoloUpload(dataUrl: string, maxWidth = 1920, quality = 0.82): Promise<string> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const scale = img.width > maxWidth ? maxWidth / img.width : 1;
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(dataUrl);
        return;
      }
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL('image/jpeg', quality));
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

async function readImageFileForSolo(file: File): Promise<{
  imageDataUrl: string;
  width: number;
  height: number;
}> {
  const rawDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = reject;
    el.src = rawDataUrl;
  });

  // Cap very large camera photos to 2200px wide (homr resizes to 1920px internally) to stay well under payload limits
  const maxW = 2200;
  if (img.width <= maxW && file.type === 'image/jpeg') {
    return { imageDataUrl: rawDataUrl, width: img.width, height: img.height };
  }

  const scale = img.width > maxW ? maxW / img.width : 1;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(img.width * scale);
  canvas.height = Math.round(img.height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return { imageDataUrl: rawDataUrl, width: img.width, height: img.height };
  }
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return {
    imageDataUrl: canvas.toDataURL('image/jpeg', 0.92),
    width: canvas.width,
    height: canvas.height,
  };
}

export const SoloWorkspace: React.FC<SoloWorkspaceProps> = ({
  fileInputRef,
  onSwitchToOrchestral,
  onTranscribingChange,
  killSignal = 0,
  currentUser = null,
  onRequestGoogleSignIn,
  onImportOrchestralPtra,
  externalDraftReloadSignal = 0,
  onRegisterAssistantBridge,
}) => {
  const [pages, setPages] = useState<SoloPageItem[]>([]);
  const [selectedPageId, setSelectedPageId] = useState<string | null>(null);
  const [isLoadingFiles, setIsLoadingFiles] = useState<boolean>(false);
  const [loadingStatus, setLoadingStatus] = useState<string>('');
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);

  // Native homr CLI flags + optional final rhythm check
  const [detectTitle, setDetectTitle] = useState<boolean>(false);
  const [largePage, setLargePage] = useState<boolean>(false);
  const [metronomeBpm, setMetronomeBpm] = useState<string>('');
  const [tempoBpm, setTempoBpm] = useState<string>('');
  const [runRhythmCheck, setRunRhythmCheck] = useState<boolean>(true);

  // Transcription state
  const [isTranscribing, setIsTranscribing] = useState<boolean>(false);
  const [elapsedSec, setElapsedSec] = useState<number>(0);
  const [result, setResult] = useState<SoloHomrResult | null>(null);
  const [activePartIdx, setActivePartIdx] = useState<number>(0);
  const [expandedXml, setExpandedXml] = useState<boolean>(false);

  // .ptra Project Archive & Owner Lock state
  const [lockPtraToOwner, setLockPtraToOwner] = useState<boolean>(false);
  const [isExportingPtra, setIsExportingPtra] = useState<boolean>(false);
  const soloPtraInputRef = useRef<HTMLInputElement>(null);

  const cancelPollRef = useRef<boolean>(false);
  const activeJobIdRef = useRef<string | null>(null);
  const lastKillSignalRef = useRef<number>(killSignal);
  const hasHydratedDraftRef = useRef<boolean>(false);

  useEffect(() => {
    if (!currentUser && lockPtraToOwner) {
      setLockPtraToOwner(false);
    }
  }, [currentUser, lockPtraToOwner]);

  // Restore saved Solo workspace draft on initial mount or when an external .ptra solo import triggers reload
  useEffect(() => {
    let alive = true;
    loadSoloDraft()
      .then((draft) => {
        if (!alive || !draft) return;
        if (Array.isArray(draft.pages) && draft.pages.length > 0) {
          setPages(draft.pages);
          setSelectedPageId(draft.selectedPageId || draft.pages[0]?.id || null);
        }
        setDetectTitle(Boolean(draft.detectTitle));
        setLargePage(Boolean(draft.largePage));
        setMetronomeBpm(typeof draft.metronomeBpm === 'string' ? draft.metronomeBpm : '');
        setTempoBpm(typeof draft.tempoBpm === 'string' ? draft.tempoBpm : '');
        setRunRhythmCheck(draft.runRhythmCheck !== false);
        if (draft.result) {
          setResult(draft.result);
          setActivePartIdx(Number(draft.activePartIdx) || 0);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (alive) hasHydratedDraftRef.current = true;
      });
    return () => {
      alive = false;
    };
  }, [externalDraftReloadSignal]);

  // Auto-save Solo workspace draft whenever pages, options, or edited transcription change
  useEffect(() => {
    if (!hasHydratedDraftRef.current) return;
    const timer = window.setTimeout(() => {
      if (pages.length === 0 && !result) {
        void clearSoloDraft().catch(() => {});
        return;
      }
      void saveSoloDraft({
        pages,
        selectedPageId,
        detectTitle,
        largePage,
        metronomeBpm,
        tempoBpm,
        runRhythmCheck,
        result,
        activePartIdx,
        updatedAt: Date.now(),
      }).catch(() => {});
    }, 600);
    return () => window.clearTimeout(timer);
  }, [
    pages,
    selectedPageId,
    detectTitle,
    largePage,
    metronomeBpm,
    tempoBpm,
    runRhythmCheck,
    result,
    activePartIdx,
  ]);

  const handleCancelSoloTranscription = useCallback(async () => {
    cancelPollRef.current = true;
    const jobId = activeJobIdRef.current;
    activeJobIdRef.current = null;
    setIsTranscribing(false);
    try {
      if (jobId) {
        await fetch(`/api/homr/jobs/${encodeURIComponent(jobId)}/cancel`, {
          method: 'POST',
        });
      } else {
        await fetch('/api/homr/kill-all', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ engine: 'solo' }),
        });
      }
    } catch {
      // Ignore network errors while stopping
    }
  }, []);

  useEffect(() => {
    onTranscribingChange?.(isTranscribing);
  }, [isTranscribing, onTranscribingChange]);

  useEffect(() => {
    if (killSignal !== lastKillSignalRef.current) {
      lastKillSignalRef.current = killSignal;
      if (isTranscribing || activeJobIdRef.current) {
        void handleCancelSoloTranscription();
      }
    }
  }, [killSignal, isTranscribing, handleCancelSoloTranscription]);

  useEffect(() => {
    if (!isTranscribing) {
      setElapsedSec(0);
      return;
    }
    const started = Date.now();
    const timer = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - started) / 1000));
    }, 500);
    return () => window.clearInterval(timer);
  }, [isTranscribing]);

  const includedPages = useMemo(() => pages.filter((p) => p.included), [pages]);

  const selectedPage = useMemo(
    () => pages.find((p) => p.id === selectedPageId) || pages[0] || null,
    [pages, selectedPageId]
  );

  const activeSummary: MusicXmlSummary | null = useMemo(() => {
    if (!result?.musicxml) return null;
    return summarizeMusicXml(result.musicxml, activePartIdx);
  }, [result?.musicxml, activePartIdx]);

  const handleImportSoloPtra = useCallback(
    async (file: File) => {
      setIsLoadingFiles(true);
      setLoadingStatus(`Opening Partitura archive ${file.name}...`);
      setErrorMessage(null);
      try {
        const imported = await importPtraArchive(file, currentUser);
        if (imported.mode === 'orchestral') {
          if (onImportOrchestralPtra) {
            onImportOrchestralPtra(file);
            return;
          }
          onSwitchToOrchestral();
          return;
        }
        const draft = imported.draft;
        setPages(Array.isArray(draft.pages) ? draft.pages : []);
        setSelectedPageId(draft.selectedPageId || draft.pages?.[0]?.id || null);
        setDetectTitle(Boolean(draft.detectTitle));
        setLargePage(Boolean(draft.largePage));
        setMetronomeBpm(typeof draft.metronomeBpm === 'string' ? draft.metronomeBpm : '');
        setTempoBpm(typeof draft.tempoBpm === 'string' ? draft.tempoBpm : '');
        setRunRhythmCheck(draft.runRhythmCheck !== false);
        setResult(draft.result || null);
        setActivePartIdx(Number(draft.activePartIdx) || 0);
        setLockPtraToOwner(Boolean(imported.lockedToOwner && currentUser));
        await saveSoloDraft(draft);
        setStatusBanner(
          `Opened "${imported.title}" from .ptra archive${
            imported.lockedToOwner
              ? ` (Owner Lock verified for ${imported.ownerEmailHint || currentUser?.email || 'your account'})`
              : ''
          }.`
        );
        window.setTimeout(() => setStatusBanner(null), 4500);
      } catch (err: any) {
        setErrorMessage(err?.message || 'Could not open .ptra project archive.');
      } finally {
        setIsLoadingFiles(false);
        setLoadingStatus('');
      }
    },
    [currentUser, onImportOrchestralPtra, onSwitchToOrchestral]
  );

  const handleToggleSoloOwnerLock = useCallback(() => {
    if (!currentUser) {
      setErrorMessage(
        'Sign in with your Google Account first to lock a .ptra file to your owner account.'
      );
      onRequestGoogleSignIn?.();
      return;
    }
    setLockPtraToOwner((prev) => {
      const next = !prev;
      setStatusBanner(
        next
          ? `Owner Lock armed: exported .ptra files will be encrypted with AES-256-GCM for ${
              currentUser.email || 'your Google Account'
            }.`
          : 'Owner Lock disabled: exported .ptra files can be opened by any Partitura user.'
      );
      window.setTimeout(() => setStatusBanner(null), 4000);
      return next;
    });
  }, [currentUser, onRequestGoogleSignIn]);

  const handleExportSoloPtra = useCallback(async () => {
    if (isExportingPtra || (pages.length === 0 && !result)) return;
    if (lockPtraToOwner && !currentUser) {
      setErrorMessage('Sign in with your Google Account to export an Owner-Locked .ptra file.');
      onRequestGoogleSignIn?.();
      return;
    }
    setIsExportingPtra(true);
    setErrorMessage(null);
    try {
      const derivedTitle =
        activeSummary?.workTitle ||
        result?.filename?.replace(/\.musicxml$/i, '') ||
        pages[0]?.sourceFileName?.replace(/\.[^/.]+$/, '') ||
        'Solo_Score';
      const exported = await exportSoloPtraArchive({
        draft: {
          pages,
          selectedPageId,
          detectTitle,
          largePage,
          metronomeBpm,
          tempoBpm,
          runRhythmCheck,
          result,
          activePartIdx,
          updatedAt: Date.now(),
        },
        title: derivedTitle,
        lockedToOwner: lockPtraToOwner,
        ownerUser: currentUser,
      });
      setStatusBanner(
        `Exported ${exported.fileName} (${exported.fileCount} archived files${
          exported.lockedToOwner ? ' · AES-256-GCM Locked to Owner' : ''
        }).`
      );
      window.setTimeout(() => setStatusBanner(null), 4500);
    } catch (err: any) {
      setErrorMessage(err?.message || 'Could not export Solo .ptra archive.');
    } finally {
      setIsExportingPtra(false);
    }
  }, [
    isExportingPtra,
    pages,
    result,
    lockPtraToOwner,
    currentUser,
    onRequestGoogleSignIn,
    activeSummary?.workTitle,
    selectedPageId,
    detectTitle,
    largePage,
    metronomeBpm,
    tempoBpm,
    runRhythmCheck,
    activePartIdx,
  ]);

  const handleIngestFiles = useCallback(
    async (fileList: FileList | File[]) => {
      const incoming = Array.from(fileList);
      if (incoming.length === 0) return;

      const ptraFile = incoming.find((f) => f.name.toLowerCase().endsWith('.ptra'));
      if (ptraFile) {
        await handleImportSoloPtra(ptraFile);
        return;
      }

      setIsLoadingFiles(true);
      setErrorMessage(null);

      try {
        const added: SoloPageItem[] = [];
        for (let i = 0; i < incoming.length; i++) {
          const file = incoming[i];
          const lower = file.name.toLowerCase();
          const isPdf = file.type === 'application/pdf' || lower.endsWith('.pdf');
          const isImg =
            file.type.startsWith('image/') ||
            lower.endsWith('.png') ||
            lower.endsWith('.jpg') ||
            lower.endsWith('.jpeg') ||
            lower.endsWith('.webp');

          if (isPdf) {
            const rendered = await renderPdfPagesForSolo(file, (curr, total) => {
              setLoadingStatus(`Rendering ${file.name} (page ${curr} of ${total})...`);
            });
            for (const rp of rendered) {
              added.push({
                id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                label: `${file.name.replace(/\.pdf$/i, '')} · Page ${rp.pageNumber}`,
                sourceFileName: file.name,
                pageNumber: rp.pageNumber,
                imageDataUrl: rp.imageDataUrl,
                width: rp.width,
                height: rp.height,
                included: true,
              });
            }
          } else if (isImg) {
            setLoadingStatus(`Loading ${file.name} (${i + 1}/${incoming.length})...`);
            const imgData = await readImageFileForSolo(file);
            added.push({
              id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              label: file.name.replace(/\.[^/.]+$/, ''),
              sourceFileName: file.name,
              pageNumber: 1,
              imageDataUrl: imgData.imageDataUrl,
              width: imgData.width,
              height: imgData.height,
              included: true,
            });
          } else {
            setErrorMessage(
              `Skipped unsupported file "${file.name}". Use .ptra, PDF, PNG, or JPEG.`
            );
          }
        }

        if (added.length > 0) {
          setPages((prev) => {
            const merged = [...prev, ...added];
            if (merged.length > 25) {
              setErrorMessage('Solo queue capped at 25 pages per transcription run.');
            }
            return merged.slice(0, 25);
          });
          setSelectedPageId((prev) => prev || added[0].id);
        }
      } catch (err: any) {
        setErrorMessage(err?.message || 'Could not read the selected score files.');
      } finally {
        setIsLoadingFiles(false);
        setLoadingStatus('');
      }
    },
    [handleImportSoloPtra]
  );

  const handleToggleInclude = (id: string) => {
    setPages((prev) => prev.map((p) => (p.id === id ? { ...p, included: !p.included } : p)));
  };

  const handleMovePage = (idx: number, direction: -1 | 1) => {
    setPages((prev) => {
      const targetIdx = idx + direction;
      if (targetIdx < 0 || targetIdx >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(idx, 1);
      next.splice(targetIdx, 0, moved);
      return next;
    });
  };

  const handleRemovePage = (id: string) => {
    setPages((prev) => {
      const next = prev.filter((p) => p.id !== id);
      if (selectedPageId === id) {
        setSelectedPageId(next[0]?.id || null);
      }
      return next;
    });
  };

  const handleClearQueue = () => {
    setPages([]);
    setSelectedPageId(null);
    setResult(null);
    setErrorMessage(null);
    setActivePartIdx(0);
    setExpandedXml(false);
  };

  const validateBpmInput = (raw: string, label: string): { valid: boolean; value: number | null; error?: string } => {
    const trimmed = raw.trim();
    if (!trimmed) return { valid: true, value: null };
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n < 20 || n > 300) {
      return { valid: false, value: null, error: `${label} must be between 20 and 300 BPM.` };
    }
    return { valid: true, value: Math.round(n) };
  };

  const handleRunSoloHomr = async () => {
    if (includedPages.length === 0 || isTranscribing) return;

    const metroCheck = validateBpmInput(metronomeBpm, 'Metronome BPM');
    if (!metroCheck.valid) {
      setErrorMessage(metroCheck.error || 'Invalid metronome BPM.');
      return;
    }
    const tempoCheck = validateBpmInput(tempoBpm, 'Playback Tempo BPM');
    if (!tempoCheck.valid) {
      setErrorMessage(tempoCheck.error || 'Invalid playback tempo BPM.');
      return;
    }

    cancelPollRef.current = false;
    setIsTranscribing(true);
    setErrorMessage(null);
    setResult(null);
    setActivePartIdx(0);

    const firstSource = includedPages[0].sourceFileName.replace(/\.[^/.]+$/, '');
    const safeStem = firstSource.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 48) || 'solo_score';

    try {
      // Keep total JSON body safely under Nginx's 32 MB reverse-proxy cap
      let uploadImages = includedPages.map((p) => p.imageDataUrl);
      const totalChars = () => uploadImages.reduce((acc, s) => acc + s.length, 0);
      if (totalChars() > 26 * 1024 * 1024) {
        uploadImages = await Promise.all(
          uploadImages.map((src) => compressDataUrlForSoloUpload(src, 1920, 0.82))
        );
      }
      if (totalChars() > 29 * 1024 * 1024) {
        throw new Error(
          'The combined pages still exceed the 30 MB upload limit. Uncheck a few pages and run in smaller batches.'
        );
      }

      let created: { ok: boolean; status: number; data: any; isTransient?: boolean } = {
        ok: false,
        status: 0,
        data: {},
      };
      for (let attempt = 0; attempt < 4; attempt++) {
        const createResp = await fetch('/api/homr/solo-jobs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            images: uploadImages,
            filenameStem: `${safeStem}_solo`,
            detectTitle,
            largePage,
            metronomeBpm: metroCheck.value,
            tempoBpm: tempoCheck.value,
            runRhythmCheck,
          }),
        });
        created = await safeParseJson(createResp);
        if (
          created.ok ||
          (created.status !== 429 &&
            created.status !== 502 &&
            created.status !== 503 &&
            created.status !== 504)
        ) {
          break;
        }
        if (cancelPollRef.current) return;
        const retryAfterSec = parseInt(createResp.headers.get('Retry-After') || '', 10);
        const waitMs =
          Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? Math.min(20_000, retryAfterSec * 1000)
            : 4000 + attempt * 3000;
        await new Promise((r) => setTimeout(r, waitMs));
      }
      if (!created.ok || !created.data?.jobId) {
        throw new Error(created.data?.message || `Could not start Solo homr job (HTTP ${created.status}).`);
      }

      const jobId = String(created.data.jobId);
      activeJobIdRef.current = jobId;
      if (cancelPollRef.current) {
        void fetch(`/api/homr/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' }).catch(
          () => {}
        );
        return;
      }

      const jobStartedAt = Date.now();
      const deadline = jobStartedAt + 310_000;
      let completedData: any = null;
      let consecutiveTransientErrors = 0;
      let extraBackoffMs = 0;
      let isFirstPoll = true;

      while (Date.now() < deadline) {
        if (cancelPollRef.current) {
          return;
        }
        const preWaitMs = (isFirstPoll ? 150 : 1200) + extraBackoffMs;
        isFirstPoll = false;
        extraBackoffMs = 0;
        if (preWaitMs > 0) {
          await new Promise((r) => setTimeout(r, preWaitMs));
        }
        if (cancelPollRef.current) {
          return;
        }
        let pollResp: Response;
        let polled: { ok: boolean; status: number; data: any; isTransient?: boolean };
        try {
          pollResp = await fetch(`/api/homr/jobs/${encodeURIComponent(jobId)}?waitMs=4000`);
          polled = await safeParseJson(pollResp);
        } catch {
          consecutiveTransientErrors++;
          if (consecutiveTransientErrors >= 16) {
            throw new Error('Lost network connection to the transcription server. Please try again.');
          }
          extraBackoffMs = 2000;
          continue;
        }
        if (!polled.ok) {
          if (polled.status === 429 && consecutiveTransientErrors < 16) {
            consecutiveTransientErrors++;
            const retryAfterSec = parseInt(pollResp.headers.get('Retry-After') || '', 10);
            extraBackoffMs =
              Number.isFinite(retryAfterSec) && retryAfterSec > 0
                ? Math.min(15_000, retryAfterSec * 1000)
                : Math.min(12_000, 2500 + consecutiveTransientErrors * 1500);
            continue;
          }
          if (
            (polled.isTransient || polled.status === 502 || polled.status === 503 || polled.status === 504) &&
            consecutiveTransientErrors < 16
          ) {
            consecutiveTransientErrors++;
            extraBackoffMs = 2000;
            continue;
          }
          if (polled.status === 404 && polled.data?.code === 'JOB_NOT_FOUND') {
            throw new Error(
              'The transcription server restarted while your job was running. Please click Run Solo Transcription again.'
            );
          }
          throw new Error(polled.data?.message || `Lost connection to homr job (HTTP ${polled.status}).`);
        }
        consecutiveTransientErrors = 0;
        if (polled.data?.status === 'cancelled') {
          return;
        }
        if (polled.data?.status === 'completed' && polled.data?.result) {
          completedData = polled.data.result;
          break;
        }
        if (polled.data?.status === 'failed') {
          throw new Error(polled.data?.error || 'Native homr transcription failed.');
        }
      }

      if (!completedData) {
        throw new Error('Solo transcription timed out. Try fewer pages at a time.');
      }

      const normalizedSoloXml = normalizeMusicXmlAccidentals(String(completedData.musicxml || ''));
      setResult({
        filename: String(completedData.filename || `${safeStem}_solo.musicxml`),
        musicxml: normalizedSoloXml,
        pagesProcessed: Number(completedData.pagesProcessed) || includedPages.length,
        elapsedMs: Number(completedData.elapsedMs) || 0,
        rhythmCheck: completedData.rhythmCheck as RhythmCheckSummary | undefined,
        manualEditsCount: 0,
      });
    } catch (err: any) {
      if (!cancelPollRef.current) {
        setErrorMessage(err?.message || 'Failed to transcribe solo score with homr.');
      }
    } finally {
      activeJobIdRef.current = null;
      setIsTranscribing(false);
      cancelPollRef.current = false;
    }
  };

  const handleSaveSoloMeasureEdit = useCallback(
    (measureNumber: string, editedText: string): string | null => {
      if (!result) return 'No transcription loaded.';
      const applied = applyMeasureTextEdit(result.musicxml, measureNumber, editedText, activePartIdx);
      if (!applied.ok) {
        return applied.error;
      }
      setResult((prev) =>
        prev
          ? {
              ...prev,
              musicxml: applied.xml,
              manualEditsCount: prev.manualEditsCount + 1,
            }
          : prev
      );
      return null;
    },
    [result, activePartIdx]
  );

  useEffect(() => {
    if (!onRegisterAssistantBridge) return;
    const bridge: SoloAssistantBridge = {
      getStateSummary: () => ({
        totalPages: pages.length,
        includedPagesCount: includedPages.length,
        detectTitle,
        largePage,
        metronomeBpm,
        tempoBpm,
        runRhythmCheck,
        isTranscribing,
        lockPtraToOwner: Boolean(lockPtraToOwner && currentUser),
        hasResult: Boolean(result?.musicxml),
        filename: result?.filename || null,
        measureCount: activeSummary?.measureCount || 0,
        measuresPreview: (activeSummary?.measures || []).slice(0, 24).map((m) => ({
          number: String(m.number),
          notes: m.tokens.join(' '),
        })),
      }),
      editMeasureNotes: (measureNumber, editedText) =>
        handleSaveSoloMeasureEdit(measureNumber, editedText),
      updateOptions: (opts) => {
        if (typeof opts.detectTitle === 'boolean') setDetectTitle(opts.detectTitle);
        if (typeof opts.largePage === 'boolean') setLargePage(opts.largePage);
        if (typeof opts.runRhythmCheck === 'boolean') setRunRhythmCheck(opts.runRhythmCheck);
        if (typeof opts.metronomeBpm === 'string') setMetronomeBpm(opts.metronomeBpm);
        if (typeof opts.tempoBpm === 'string') setTempoBpm(opts.tempoBpm);
      },
      setOwnerLock: (locked) => {
        if (locked && !currentUser) {
          onRequestGoogleSignIn?.();
          return false;
        }
        setLockPtraToOwner(locked);
        return true;
      },
      runTranscription: async () => {
        if (includedPages.length === 0 || isTranscribing) return false;
        void handleRunSoloHomr();
        return true;
      },
      stopTranscription: async () => {
        await handleCancelSoloTranscription();
      },
      clearQueue: () => {
        handleClearQueue();
      },
      exportPtra: async () => {
        if (pages.length === 0 && !result) return false;
        await handleExportSoloPtra();
        return true;
      },
      exportXml: () => {
        if (!result?.musicxml) return false;
        triggerMusicXmlDownload(result.musicxml, result.filename);
        return true;
      },
      exportMidi: () => {
        if (!result?.musicxml) return false;
        triggerMidiDownload(result.musicxml, result.filename);
        return true;
      },
    };
    onRegisterAssistantBridge(bridge);
    return () => onRegisterAssistantBridge(null);
  }, [
    onRegisterAssistantBridge,
    pages,
    includedPages,
    detectTitle,
    largePage,
    metronomeBpm,
    tempoBpm,
    runRhythmCheck,
    isTranscribing,
    lockPtraToOwner,
    currentUser,
    result,
    activeSummary,
    handleSaveSoloMeasureEdit,
    onRequestGoogleSignIn,
    handleCancelSoloTranscription,
    handleExportSoloPtra,
  ]);

  return (
    <div
      className="max-w-[1440px] mx-auto pt-2 pb-12 space-y-6"
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragging(false);
        if (e.dataTransfer.files?.length) {
          handleIngestFiles(e.dataTransfer.files);
        }
      }}
    >
      {/* Hidden multi-file input wired to both header CTA and workspace dropzone */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".ptra,.pdf,application/pdf,image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={(e) => {
          if (e.target.files?.length) {
            handleIngestFiles(e.target.files);
          }
          e.target.value = '';
        }}
      />
      <input
        ref={soloPtraInputRef}
        type="file"
        accept=".ptra"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) {
            void handleImportSoloPtra(f);
          }
          e.target.value = '';
        }}
      />

      {/* Solo Drag Overlay */}
      {isDragging && (
        <div className="fixed inset-0 z-50 bg-black/90 backdrop-blur-sm flex items-center justify-center p-8 pointer-events-none">
          <div className="max-w-lg w-full md3-dialog border border-amber-400/60 p-10 text-center">
            <FileUp className="w-9 h-9 text-amber-400 mx-auto mb-4" />
            <h2 className="font-display text-2xl font-medium text-neutral-100 mb-2">
              Drop Solo Score PDF, Page Images, or .ptra Project
            </h2>
            <p className="text-sm text-neutral-400 leading-relaxed">
              Adds full uncropped pages into the native homr queue or reopens a saved .ptra archive.
            </p>
          </div>
        </div>
      )}

      {/* Workspace Header Strip */}
      <section className="flex flex-wrap items-end justify-between gap-4 border-b border-neutral-800 pb-5">
        <div className="space-y-1.5">
          <p className="text-xs font-mono tracking-[0.14em] uppercase text-amber-400/90">
            Solo Software · Native homr Engine
          </p>
          <h1 className="font-display text-2xl sm:text-3xl font-medium tracking-tight text-neutral-100 text-balance">
            Direct Solo &amp; Grand-Staff Transcription
          </h1>
          <p className="text-sm text-neutral-400 max-w-2xl leading-relaxed">
            Runs native full-page <span className="font-mono text-neutral-300">homr</span> directly without orchestral stave slicing—ideal for piano grand staves, vocal sheets, and solo instrumental scores.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={isLoadingFiles || isTranscribing}
            onClick={() => soloPtraInputRef.current?.click()}
            title="Open an existing .ptra project archive file"
            className="md3-btn-outlined px-3 py-2 text-xs font-medium text-neutral-200 whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
          >
            <FolderOpen className="w-3.5 h-3.5 text-amber-400" />
            <span>Open .ptra</span>
          </button>

          <button
            type="button"
            onClick={handleToggleSoloOwnerLock}
            title={
              currentUser
                ? lockPtraToOwner
                  ? `Owner Lock ON: .ptra exports are AES-256-GCM encrypted so only ${currentUser.email} can open them in Partitura`
                  : 'Click to lock exported .ptra files to your Google Account'
                : 'Sign in with Google to lock exported .ptra files to your owner account'
            }
            className={`px-3 py-2 text-xs font-medium whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 cursor-pointer ${
              lockPtraToOwner && currentUser
                ? 'md3-btn-tonal'
                : 'md3-btn-outlined text-neutral-300 hover:text-neutral-100'
            }`}
          >
            {lockPtraToOwner && currentUser ? (
              <Lock className="w-3.5 h-3.5 text-amber-400" />
            ) : (
              <Unlock className="w-3.5 h-3.5 text-neutral-400" />
            )}
            <span>
              {lockPtraToOwner && currentUser ? 'Locked to Owner' : 'Lock .ptra to Owner'}
            </span>
          </button>

          {(pages.length > 0 || Boolean(result)) && (
            <button
              type="button"
              disabled={isExportingPtra || isTranscribing}
              onClick={() => void handleExportSoloPtra()}
              title="Package all score pages, homr MusicXML, MIDI, and text note previews into a single .ptra archive"
              className="md3-btn-outlined px-3 py-2 text-xs font-semibold text-neutral-100 whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
            >
              {isExportingPtra ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
              ) : (
                <FolderArchive className="w-3.5 h-3.5 text-amber-400" />
              )}
              <span>{isExportingPtra ? 'Building .ptra...' : 'Export .ptra'}</span>
            </button>
          )}

          <button
            type="button"
            onClick={onSwitchToOrchestral}
            className="md3-btn-outlined px-3.5 py-2 text-xs font-medium text-neutral-300 hover:text-neutral-100 whitespace-nowrap shrink-0 cursor-pointer"
          >
            ← Switch to Orchestral Studio
          </button>
        </div>
      </section>

      {/* Status Notice */}
      {statusBanner && (
        <div className="border border-emerald-500/35 bg-emerald-500/10 rounded-xl px-4 py-2.5 flex items-center justify-between gap-4">
          <div className="flex items-center gap-2 text-xs text-emerald-300 font-medium">
            <Check className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{statusBanner}</span>
          </div>
          <button
            type="button"
            onClick={() => setStatusBanner(null)}
            className="text-xs font-medium text-emerald-300 hover:text-emerald-100 whitespace-nowrap shrink-0 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Error Notice */}
      {errorMessage && (
        <div className="border border-rose-500/35 bg-rose-500/10 rounded-xl px-4 py-3 flex items-center justify-between gap-4">
          <div className="flex items-start gap-2.5 text-xs text-rose-200">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <span>{errorMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => setErrorMessage(null)}
            className="text-xs font-medium text-rose-300 hover:text-rose-100 whitespace-nowrap shrink-0 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Main 12-Column Solo Workstation */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left Column (5 cols): Upload Queue + Native homr Flag Controls */}
        <div className="lg:col-span-5 space-y-5">
          {/* Page Upload & Queue Panel */}
          <div className="md3-card-elevated overflow-hidden">
            <div className="px-4 py-3.5 border-b border-neutral-800 flex items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-neutral-100">Score Pages</h2>
                <p className="text-xs font-mono tabular-nums text-neutral-400 mt-0.5">
                  {includedPages.length} of {pages.length} selected · PDF, PNG, JPEG
                </p>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={isLoadingFiles || isTranscribing}
                  onClick={() => fileInputRef.current?.click()}
                  className="md3-btn-outlined px-3 py-1.5 text-xs font-medium text-neutral-200 inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-45"
                >
                  <Plus className="w-3.5 h-3.5 text-amber-400" />
                  <span>Add Files</span>
                </button>
                {pages.length > 0 && (
                  <button
                    type="button"
                    disabled={isLoadingFiles || isTranscribing}
                    onClick={handleClearQueue}
                    className="md3-btn-outlined px-2.5 py-1.5 text-xs font-medium text-neutral-400 hover:text-rose-300 whitespace-nowrap cursor-pointer disabled:opacity-45"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>

            {isLoadingFiles ? (
              <div className="p-8 text-center space-y-2.5">
                <Loader2 className="w-6 h-6 animate-spin text-amber-400 mx-auto" />
                <p className="text-xs font-mono text-neutral-300">
                  {loadingStatus || 'Preparing score pages...'}
                </p>
              </div>
            ) : pages.length === 0 ? (
              <div
                role="button"
                tabIndex={0}
                onClick={() => fileInputRef.current?.click()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
                className="p-8 text-center hover:bg-neutral-900/40 transition-colors cursor-pointer space-y-4"
              >
                <div className="w-11 h-11 rounded-lg bg-black border border-neutral-800 flex items-center justify-center mx-auto">
                  <FileUp className="w-5 h-5 text-amber-400" />
                </div>
                <div className="space-y-1">
                  <p className="text-sm font-semibold text-neutral-100">
                    Drop solo PDF or page images here
                  </p>
                  <p className="text-xs text-neutral-400 leading-relaxed max-w-xs mx-auto">
                    Multi-page PDFs expand automatically so you can reorder or skip cover pages before running homr.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    fileInputRef.current?.click();
                  }}
                  className="md3-btn-filled px-4 py-2 text-xs font-semibold inline-flex items-center gap-2 whitespace-nowrap cursor-pointer"
                >
                  <FileUp className="w-3.5 h-3.5" />
                  <span>Select Solo Score Files</span>
                </button>
              </div>
            ) : (
              <div className="max-h-[320px] overflow-y-auto divide-y divide-neutral-800/70">
                {pages.map((page, idx) => {
                  const isSelected = selectedPage?.id === page.id;
                  return (
                    <div
                      key={page.id}
                      onClick={() => setSelectedPageId(page.id)}
                      className={`px-3.5 py-2.5 flex items-center justify-between gap-3 cursor-pointer transition-colors ${
                        isSelected ? 'bg-amber-500/10' : 'hover:bg-neutral-900/60'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <button
                          type="button"
                          aria-label={page.included ? 'Exclude page' : 'Include page'}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleToggleInclude(page.id);
                          }}
                          className={`w-4 h-4 rounded-xs border flex items-center justify-center shrink-0 cursor-pointer ${
                            page.included
                              ? 'bg-amber-400 border-amber-400 text-black'
                              : 'bg-black border-neutral-700 text-transparent'
                          }`}
                        >
                          <Check className="w-3 h-3 stroke-[3]" />
                        </button>

                        <img
                          src={page.imageDataUrl}
                          alt={page.label}
                          referrerPolicy="no-referrer"
                          className="w-8 h-10 object-cover rounded-xs border border-neutral-800 bg-white shrink-0"
                        />

                        <div className="min-w-0">
                          <div
                            className={`text-xs font-medium truncate ${
                              page.included ? 'text-neutral-100' : 'text-neutral-500 line-through'
                            }`}
                          >
                            <span className="font-mono tabular-nums text-neutral-400 mr-1.5">
                              {String(idx + 1).padStart(2, '0')}
                            </span>
                            {page.label}
                          </div>
                          <div className="text-[11px] font-mono tabular-nums text-neutral-500">
                            {page.width}×{page.height}px
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          title="Move up"
                          disabled={idx === 0 || isTranscribing}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleMovePage(idx, -1);
                          }}
                          className="p-1 text-neutral-400 hover:text-neutral-100 disabled:opacity-30 cursor-pointer"
                        >
                          <ArrowUp className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          title="Move down"
                          disabled={idx === pages.length - 1 || isTranscribing}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleMovePage(idx, 1);
                          }}
                          className="p-1 text-neutral-400 hover:text-neutral-100 disabled:opacity-30 cursor-pointer"
                        >
                          <ArrowDown className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          title="Remove page"
                          disabled={isTranscribing}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleRemovePage(page.id);
                          }}
                          className="p-1 text-neutral-500 hover:text-rose-400 disabled:opacity-30 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Native homr Options & Attachments Panel */}
          <div className="md3-card-elevated p-5 space-y-4">
            <div>
              <h2 className="text-sm font-semibold text-neutral-100">
                Native homr Options
              </h2>
              <p className="text-xs text-neutral-400 mt-0.5">
                Passed directly to the built-in homr engine for full-page solo recognition.
              </p>
            </div>

            <div className="space-y-2.5">
              <label className="flex items-start justify-between gap-3 py-1.5 cursor-pointer">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-neutral-200">
                    Detect Printed Title
                  </div>
                  <div className="text-[11px] text-neutral-500">
                    Runs homr&apos;s built-in title OCR (off skips OCR via <span className="font-mono">--no-title</span> for faster runs)
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={detectTitle}
                  disabled={isTranscribing}
                  onChange={(e) => setDetectTitle(e.target.checked)}
                  className="mt-0.5 accent-amber-400 w-4 h-4 shrink-0 cursor-pointer"
                />
              </label>

              <label className="flex items-start justify-between gap-3 py-1.5 border-t border-neutral-800/70 pt-2.5 cursor-pointer">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-neutral-200">
                    Large Page Layout
                  </div>
                  <div className="text-[11px] text-neutral-500">
                    Adds <span className="font-mono">--output-large-page</span> formatting instructions to MusicXML
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={largePage}
                  disabled={isTranscribing}
                  onChange={(e) => setLargePage(e.target.checked)}
                  className="mt-0.5 accent-amber-400 w-4 h-4 shrink-0 cursor-pointer"
                />
              </label>

              <label className="flex items-start justify-between gap-3 py-1.5 border-t border-neutral-800/70 pt-2.5 cursor-pointer">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-neutral-200">
                    Final Rhythm Balance Check
                  </div>
                  <div className="text-[11px] text-neutral-500">
                    Runs V-RLE beam &amp; beat-sum verification after homr and surfaces final edits only
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={runRhythmCheck}
                  disabled={isTranscribing}
                  onChange={(e) => setRunRhythmCheck(e.target.checked)}
                  className="mt-0.5 accent-amber-400 w-4 h-4 shrink-0 cursor-pointer"
                />
              </label>

              <div className="grid grid-cols-2 gap-3 border-t border-neutral-800/70 pt-3">
                <div className="space-y-1">
                  <label
                    htmlFor="solo-metronome-bpm"
                    className="block text-xs font-medium text-neutral-300"
                  >
                    Metronome BPM
                  </label>
                  <input
                    id="solo-metronome-bpm"
                    type="number"
                    min={20}
                    max={300}
                    placeholder="Optional (e.g. 120)"
                    value={metronomeBpm}
                    disabled={isTranscribing}
                    onChange={(e) => setMetronomeBpm(e.target.value)}
                    className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums text-neutral-100 bg-black border border-neutral-800 rounded-lg focus:outline-none focus:border-amber-400/70"
                  />
                </div>
                <div className="space-y-1">
                  <label
                    htmlFor="solo-tempo-bpm"
                    className="block text-xs font-medium text-neutral-300"
                  >
                    Playback Tempo BPM
                  </label>
                  <input
                    id="solo-tempo-bpm"
                    type="number"
                    min={20}
                    max={300}
                    placeholder="Optional (e.g. 120)"
                    value={tempoBpm}
                    disabled={isTranscribing}
                    onChange={(e) => setTempoBpm(e.target.value)}
                    className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums text-neutral-100 bg-black border border-neutral-800 rounded-lg focus:outline-none focus:border-amber-400/70"
                  />
                </div>
              </div>
            </div>

            <div className="pt-1 flex items-center gap-2">
              {isTranscribing ? (
                <button
                  type="button"
                  onClick={handleCancelSoloTranscription}
                  className="md3-btn-tonal-danger w-full px-4 py-2.5 text-xs font-semibold flex items-center justify-center gap-2 whitespace-nowrap cursor-pointer"
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                  <span>Kill Transcription ({elapsedSec}s)</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={includedPages.length === 0 || isLoadingFiles}
                  onClick={handleRunSoloHomr}
                  className="md3-btn-filled w-full px-4 py-2.5 text-xs font-semibold flex items-center justify-center gap-2 whitespace-nowrap cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                >
                  <Music className="w-4 h-4" />
                  <span>
                    {includedPages.length === 0
                      ? 'Add Score Pages to Transcribe'
                      : `Transcribe Solo Score (${includedPages.length} ${
                          includedPages.length === 1 ? 'Page' : 'Pages'
                        })`}
                  </span>
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Right Column (7 cols): Live Page Preview + Final Checks, Editable Notes & Export */}
        <div className="lg:col-span-7 space-y-5">
          {/* Transcription Results Card */}
          {isTranscribing ? (
            <div className="md3-card-elevated p-8 space-y-4">
              <div className="flex items-center justify-between gap-4">
                <div className="flex items-center gap-3">
                  <Loader2 className="w-5 h-5 animate-spin text-amber-400 shrink-0" />
                  <div>
                    <h2 className="text-sm font-semibold text-neutral-100">
                      Running native homr on {includedPages.length}{' '}
                      {includedPages.length === 1 ? 'page' : 'pages'}...
                    </h2>
                    <p className="text-xs text-neutral-400 mt-0.5">
                      Recognizing staves, grand-staff brackets, pitches, and durations
                      {detectTitle ? ' (including title OCR)' : ''}.
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-3 shrink-0">
                  <span className="text-xs font-mono tabular-nums text-amber-300">
                    {elapsedSec}s
                  </span>
                  <button
                    type="button"
                    onClick={handleCancelSoloTranscription}
                    className="md3-btn-tonal-danger px-2.5 py-1 text-[11px] font-semibold flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                  >
                    <Square className="w-3 h-3 fill-current" />
                    <span>Stop</span>
                  </button>
                </div>
              </div>
              <div className="h-1 w-full bg-neutral-900 rounded-full overflow-hidden">
                <div className="h-full w-1/3 bg-amber-400/80 animate-pulse rounded-full" />
              </div>
            </div>
          ) : result && activeSummary ? (
            <div className="md3-card-elevated p-5 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="text-sm font-semibold text-neutral-100 truncate">
                    {activeSummary.workTitle || result.filename.replace(/\.musicxml$/i, '')}
                  </h2>
                  <div className="text-[11px] font-mono tabular-nums text-neutral-400 mt-1">
                    {result.pagesProcessed} {result.pagesProcessed === 1 ? 'page' : 'pages'} ·{' '}
                    {activeSummary.measureCount} measures · {activeSummary.noteCount} notes ·{' '}
                    {activeSummary.restCount} rests · Clef {activeSummary.clefLabel} · Key{' '}
                    {activeSummary.keyLabel} · Time {activeSummary.timeSignature}
                    {result.elapsedMs > 0 ? ` · ${(result.elapsedMs / 1000).toFixed(1)}s` : ''}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => setExpandedXml((prev) => !prev)}
                    className="md3-btn-outlined px-2.5 py-1.5 text-xs font-medium text-neutral-200 inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                  >
                    <FileCode2 className="w-3.5 h-3.5 text-sky-400" />
                    <span>{expandedXml ? 'Hide XML' : 'Inspect XML'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      try {
                        triggerMidiDownload(result.musicxml, result.filename);
                      } catch (err: any) {
                        setErrorMessage(err?.message || 'Could not export MIDI file.');
                      }
                    }}
                    className="md3-btn-tonal px-2.5 py-1.5 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download .mid</span>
                  </button>
                  <button
                    type="button"
                    disabled={isExportingPtra}
                    onClick={() => void handleExportSoloPtra()}
                    title="Export complete Solo project archive (.ptra) including pages, MusicXML, MIDI, and text note previews"
                    className="md3-btn-outlined px-2.5 py-1.5 text-xs font-medium text-neutral-100 inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-45"
                  >
                    {isExportingPtra ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                    ) : lockPtraToOwner && currentUser ? (
                      <Lock className="w-3.5 h-3.5 text-amber-400" />
                    ) : (
                      <FolderArchive className="w-3.5 h-3.5 text-amber-400" />
                    )}
                    <span>
                      {isExportingPtra
                        ? 'Building .ptra...'
                        : lockPtraToOwner && currentUser
                        ? 'Export Locked .ptra'
                        : 'Export .ptra'}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => triggerMusicXmlDownload(result.musicxml, result.filename)}
                    className="md3-btn-filled-emerald px-3 py-1.5 text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download .musicxml</span>
                  </button>
                </div>
              </div>

              {/* Part / Staff Tabs if homr emitted multiple parts */}
              {activeSummary.parts && activeSummary.parts.length > 1 && (
                <div className="md3-segmented-group flex flex-wrap items-center gap-1">
                  {activeSummary.parts.map((pt) => (
                    <button
                      key={`solo-pt-${pt.id}-${pt.index}`}
                      type="button"
                      onClick={() => setActivePartIdx(pt.index)}
                      className={`md3-segmented-btn px-3 py-1 text-xs font-medium whitespace-nowrap cursor-pointer ${
                        activePartIdx === pt.index
                          ? 'md3-segmented-btn-active'
                          : 'text-neutral-400 hover:text-neutral-200'
                      }`}
                    >
                      {pt.name} ({pt.measureCount}m)
                    </button>
                  ))}
                </div>
              )}

              {/* Final Rhythm Checks & Inline Editable Measures */}
              <EditableMeasureList
                idPrefix={`solo-part-${activePartIdx}`}
                measures={activeSummary.measures}
                rhythmCheck={activePartIdx === 0 ? result.rhythmCheck : undefined}
                manualEditsCount={result.manualEditsCount}
                maxHeightClass="max-h-72"
                onSaveMeasureEdit={handleSaveSoloMeasureEdit}
              />

              {expandedXml && (
                <pre className="p-3 rounded-lg bg-black border border-neutral-800 text-[11px] font-mono text-neutral-300 max-h-64 overflow-auto whitespace-pre">
                  {result.musicxml}
                </pre>
              )}
            </div>
          ) : (
            <div className="md3-card-elevated p-5 flex flex-wrap items-center justify-between gap-4">
              <div className="space-y-1">
                <h2 className="text-sm font-semibold text-neutral-100">
                  Solo MusicXML Output
                </h2>
                <p className="text-xs text-neutral-400">
                  {pages.length === 0
                    ? 'Upload a solo score PDF or page images on the left to begin.'
                    : 'Review your page order and homr flags on the left, then click Transcribe Solo Score.'}
                </p>
              </div>
              <span className="text-xs font-mono text-neutral-500">
                Full-page native homr · Editable notes
              </span>
            </div>
          )}

          {/* Selected Page Preview */}
          <div className="md3-card-elevated overflow-hidden">
            <div className="px-4 py-3 border-b border-neutral-800 flex items-center justify-between gap-3">
              <span className="text-xs font-semibold text-neutral-200 truncate">
                {selectedPage ? `Page Preview — ${selectedPage.label}` : 'Page Preview'}
              </span>
              {selectedPage && (
                <span className="text-[11px] font-mono tabular-nums text-neutral-400 shrink-0">
                  {selectedPage.width}×{selectedPage.height}px ·{' '}
                  {selectedPage.included ? 'Included' : 'Excluded'}
                </span>
              )}
            </div>
            <div className="p-4 bg-black/80 max-h-[620px] overflow-auto flex justify-center">
              {selectedPage ? (
                <img
                  src={selectedPage.imageDataUrl}
                  alt={selectedPage.label}
                  referrerPolicy="no-referrer"
                  className={`max-w-full h-auto rounded-md border border-neutral-800 bg-white ${
                    selectedPage.included ? '' : 'opacity-40'
                  }`}
                />
              ) : (
                <div className="py-20 text-center text-xs text-neutral-500">
                  Selected score pages will preview here at full resolution.
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
