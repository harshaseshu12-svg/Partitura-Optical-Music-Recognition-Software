/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useRef, useMemo, useEffect, useCallback } from 'react';
import {
  extractFirstInstrumentPageFromPdf,
  openScorePdfSessionFromBlob,
  createLeftHalfAiCropFromCanvas,
  createLeftHalfAiCropFromImageDataUrl,
  detectStavesFromCanvas,
  detectVerticalBarlinesFromCanvas,
  computeAutoDividersFromStaves,
  reDetectPageGapsFromImage,
  createMeasureOneHeaderAiCrop,
  cropHorizontalStaveStrip,
  ScorePdfSession,
  RenderedPageData,
  FirstInstrumentPagePayload,
  StaveHeaderDetection,
} from './services/pdf';
import { formatClefDisplayName } from './services/clefKeyMatcher';
import {
  CONCERT_KEY_OPTIONS,
  TRANSPOSITION_OPTIONS,
  formatFifthsLabel,
  normalizeFifths,
  parseConcertKeyToFifths,
  getInstrumentTranspositionInfo,
  findConcertPitchStaveHints,
  deriveStaveHeadersFromConcertKey,
} from './services/keyTransposition';
import {
  summarizeMusicXml,
  triggerMusicXmlDownload,
  MusicXmlSummary,
} from './services/musicXmlSummary';
import {
  concatenateBatchMusicXmls,
  postProcessPartMusicXml,
  mergePartMusicXmlsToFullScore,
  PartXmlMetadata,
  FullScoreMergeResult,
} from './services/musicXmlPostProcess';
import {
  PERCUSSION_PRESETS,
  getPercussionPresetById,
  inferPercussionPresetId,
  PercussionPresetId,
} from './services/percussionDrumMaps';
import { applyMeasureTextEdit } from './services/musicXmlEditor';
import { triggerMidiDownload } from './services/musicXmlToMidi';
import { downloadOrchestralBundleZip } from './services/scoreZipExport';
import {
  saveOrchestralProject,
  listOrchestralProjectSummaries,
  loadOrchestralProject,
  deleteOrchestralProject,
  syncAllLocalProjectsToCloud,
  saveSoloDraft,
  SavedOrchestralProjectRecord,
  SavedOrchestralProjectSummary,
} from './services/projectStorage';
import {
  exportOrchestralPtraArchive,
  importPtraArchive,
} from './services/ptraArchive';
import {
  auth,
  onAuthStateChanged,
  signInWithGooglePopup,
  signOutGoogleUser,
  User,
} from './services/firebase';
import {
  EditableMeasureList,
  RhythmCheckSummary,
} from './components/EditableMeasureList';
import { SoloWorkspace, SoloAssistantBridge } from './components/SoloWorkspace';
import {
  StudioAssistantDrawer,
  StudioAssistantAction,
  StudioActionReceipt,
} from './components/StudioAssistantDrawer';
import {
  FileUp,
  Loader2,
  AlertCircle,
  ZoomIn,
  ZoomOut,
  Search,
  ChevronLeft,
  ChevronRight,
  Plus,
  Trash2,
  CopyCheck,
  RotateCcw,
  GripHorizontal,
  GripVertical,
  LayoutGrid,
  ArrowRight,
  Layers,
  Music,
  Eye,
  ChevronUp,
  ChevronDown,
  SlidersHorizontal,
  Crosshair,
  Download,
  FileCode2,
  Square,
  FolderArchive,
  Save,
  FolderOpen,
  Cloud,
  LogIn,
  LogOut,
  Lock,
  Unlock,
  Terminal,
} from 'lucide-react';
import heroScoreImg from './assets/images/partitura_hero_score_1795754101736.jpg';

export interface IdentifiedPart {
  staveIndex: number;
  name: string;
  shortName: string;
  section: 'Woodwinds' | 'Brass' | 'Percussion' | 'Strings' | 'Keyboards' | 'Vocal' | 'Other';
  clef: 'treble' | 'bass' | 'alto' | 'tenor' | 'percussion';
  transposition: string;
  percussionPreset?: PercussionPresetId | string;
  box_2d: [number, number, number, number]; // [ymin, xmin, ymax, xmax] 0-1000 on full page
  staveBand?: [number, number]; // [ymin, ymax] 0-1000
}

export interface ScoreAnalysisResult {
  title: string;
  composer: string;
  ensembleType: string;
  keySignature: string;
  timeSignature: string;
  pageNumber: number;
  pageCount: number;
  partsCount: number;
  parts: IdentifiedPart[];
}

export interface PageDividerLayout {
  pageNumber: number;
  dividers: number[]; // Sorted K+1 Y coordinates in 0..1000 scale (Horizontal stave dividers)
  slicePartIds: number[]; // K part staveIndex assignments (0 = Unassigned/Margin)
  verticalDividers: number[]; // Sorted M+1 X coordinates in 0..1000 scale: [m1StartAfterClef, bar1, bar2, ..., endBar]
  systemLeftX: number; // Leftmost system barline X (before Clef/Key/Time) in 0..1000 scale
  staveHeaders?: StaveHeaderDetection[]; // Written Clef & Key Signature per stave derived from Concert Key
  hasEnsembleTimeSignature?: boolean;
  concertFifths?: number; // Single Concert Pitch key (-7..+7 fifths) used to transpose all instruments
  concertKeySource?: string; // e.g. "AI · Stave #1 (Flute 1)" or "Manual"
}

export interface StitchedInstrumentStrip {
  pageNumber: number;
  sliceIndex: number;
  staveIndex: number;
  partName: string;
  shortName: string;
  ymin: number;
  ymax: number;
  imageDataUrl: string;
}

async function padStripForHomr(imageDataUrl: string): Promise<string> {
  // Server-side prepare_strip() trims dead margins and enforces homr's >= 420px SegNet padding.
  // Passing strips <= 1920px straight through avoids a redundant lossy JPEG round-trip and cuts
  // upload payload size by ~50-65% with zero loss in recognition quality.
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = reject;
      el.src = imageDataUrl;
    });
    if (img.width <= 1920) {
      return imageDataUrl;
    }
    const scale = 1920 / img.width;
    const canvas = document.createElement('canvas');
    canvas.width = 1920;
    canvas.height = Math.max(1, Math.round(img.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return imageDataUrl;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.9);
  } catch {
    return imageDataUrl;
  }
}

async function safeParseJsonResponse(resp: Response): Promise<{
  ok: boolean;
  status: number;
  data: any;
}> {
  const rawText = await resp.text();
  try {
    const data = rawText ? JSON.parse(rawText) : {};
    return { ok: resp.ok, status: resp.status, data };
  } catch {
    const looksLikeHtml = /^\s*<!doctype|^\s*<html/i.test(rawText);
    const isRateLimited = resp.status === 429 || /^\s*rate exceeded/i.test(rawText);
    // Nginx error_page 502 503 504 = /warmup.html rewrites 502/503/504 status to HTTP 200 HTML
    const isWarmupHtml =
      looksLikeHtml && (resp.status === 200 || resp.status === 502 || resp.status === 503 || resp.status === 504);
    const effectiveStatus = isRateLimited ? 429 : isWarmupHtml ? 503 : resp.status;
    const fallbackMessage =
      effectiveStatus === 413
        ? 'The combined strip images were too large for a single upload. Try transcribing a single page or individual systems.'
        : effectiveStatus === 429
        ? 'Proxy rate limit reached. Retrying automatically...'
        : effectiveStatus === 504 || effectiveStatus === 502 || effectiveStatus === 503
        ? 'The server took too long to respond while transcribing. Try transcribing a single system or reload the page.'
        : looksLikeHtml
        ? `Server returned an unexpected HTML error page (HTTP ${resp.status}). Please try again.`
        : rawText.trim().slice(0, 220) || `Request failed with HTTP ${resp.status}.`;
    return {
      ok: false,
      status: effectiveStatus,
      data: { message: fallbackMessage },
    };
  }
}

interface HomrTranscriptionEntry {
  filename: string;
  rawMusicxml: string;
  musicxml: string;
  partId?: number;
  pagesProcessed: number;
  elapsedMs: number;
  fallbackSystemsCount?: number;
  rhythmCheck?: RhythmCheckSummary;
  manualEditsCount?: number;
  summary: MusicXmlSummary;
}

type ActiveStage =
  | 'stage0_preprocess'
  | 'stage1_identify'
  | 'stage2_horizontal'
  | 'stage2_vertical'
  | 'stage3_strips'
  | 'stage5_homr';
type OverlayMode = 'labels' | 'ribbons' | 'none';
type SectionFilter = 'All' | 'Woodwinds' | 'Brass' | 'Percussion' | 'Strings' | 'Keyboards' | 'Vocal' | 'Other';
type Stage3ViewMode = 'grid_and_strips' | 'strips_only';

function compressPageRanges(pages: number[]): string {
  if (pages.length === 0) return 'None';
  const sorted = [...pages].sort((a, b) => a - b);
  const ranges: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const curr = sorted[i];
    if (curr === prev + 1) {
      prev = curr;
    } else {
      ranges.push(start === prev ? `${start}` : `${start}–${prev}`);
      start = curr;
      prev = curr;
    }
  }
  ranges.push(start === prev ? `${start}` : `${start}–${prev}`);
  return ranges.join(', ');
}

const SECTION_COLORS: Record<
  IdentifiedPart['section'],
  { border: string; bg: string; ribbonBg: string; text: string; accentHex: string }
> = {
  Woodwinds: {
    border: 'border-emerald-400',
    bg: 'bg-emerald-500/15',
    ribbonBg: 'bg-emerald-500/12',
    text: 'text-emerald-300',
    accentHex: '#34d399',
  },
  Brass: {
    border: 'border-amber-400',
    bg: 'bg-amber-500/15',
    ribbonBg: 'bg-amber-500/12',
    text: 'text-amber-300',
    accentHex: '#fbbf24',
  },
  Percussion: {
    border: 'border-rose-400',
    bg: 'bg-rose-500/15',
    ribbonBg: 'bg-rose-500/12',
    text: 'text-rose-300',
    accentHex: '#fb7185',
  },
  Strings: {
    border: 'border-sky-400',
    bg: 'bg-sky-500/15',
    ribbonBg: 'bg-sky-500/12',
    text: 'text-sky-300',
    accentHex: '#38bdf8',
  },
  Keyboards: {
    border: 'border-violet-400',
    bg: 'bg-violet-500/15',
    ribbonBg: 'bg-violet-500/12',
    text: 'text-violet-300',
    accentHex: '#a78bfa',
  },
  Vocal: {
    border: 'border-teal-400',
    bg: 'bg-teal-500/15',
    ribbonBg: 'bg-teal-500/12',
    text: 'text-teal-300',
    accentHex: '#2dd4bf',
  },
  Other: {
    border: 'border-neutral-400',
    bg: 'bg-neutral-500/15',
    ribbonBg: 'bg-neutral-500/12',
    text: 'text-neutral-300',
    accentHex: '#a3a3a3',
  },
};

export function getStripKey(strip: StitchedInstrumentStrip): string {
  return `p${strip.pageNumber}-s${strip.staveIndex}-${strip.ymin}-${strip.ymax}`;
}

export function App() {
  const [activeStage, setActiveStage] = useState<ActiveStage>('stage0_preprocess');
  const [isDraggingFile, setIsDraggingFile] = useState<boolean>(false);
  const [heroImgError, setHeroImgError] = useState<boolean>(false);
  const [isAnalyzing, setIsAnalyzing] = useState<boolean>(false);
  const [progressStatus, setProgressStatus] = useState<string>('');
  const [progressPct, setProgressPct] = useState<number>(0);

  const [currentFile, setCurrentFile] = useState<{ name: string; size: number } | null>(null);
  const [pdfSession, setPdfSession] = useState<ScorePdfSession | null>(null);
  const [primaryMusicPage, setPrimaryMusicPage] = useState<number>(1);
  const [includedPages, setIncludedPages] = useState<number[]>([1]);
  const [pageThumbnails, setPageThumbnails] = useState<Record<number, string>>({});
  const [focusedPreprocessPage, setFocusedPreprocessPage] = useState<number>(1);
  const [rangeStartInput, setRangeStartInput] = useState<string>('1');
  const [rangeEndInput, setRangeEndInput] = useState<string>('1');
  const [isReidentifyingPage, setIsReidentifyingPage] = useState<boolean>(false);
  const [renderedPage, setRenderedPage] = useState<FirstInstrumentPagePayload | null>(null);
  const [analysisResult, setAnalysisResult] = useState<ScoreAnalysisResult | null>(null);

  // Stage 1 controls
  const [sectionFilter, setSectionFilter] = useState<SectionFilter>('All');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [overlayMode, setOverlayMode] = useState<OverlayMode>('labels');
  const [zoomLevel, setZoomLevel] = useState<number>(0.85);
  const [hoveredPartIndex, setHoveredPartIndex] = useState<number | null>(null);
  const [selectedPartIndex, setSelectedPartIndex] = useState<number | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Stage 2 & Stage 3: Partifi 2D Measure Grid (Horizontal Stave + Vertical Barline Dividers) State
  const [stage2PageNum, setStage2PageNum] = useState<number>(1);
  const [stage2PageData, setStage2PageData] = useState<RenderedPageData | null>(null);
  const [isLoadingStage2Page, setIsLoadingStage2Page] = useState<boolean>(false);
  const [isAutoDetectingGaps, setIsAutoDetectingGaps] = useState<boolean>(false);
  const [isSnappingClefKey, setIsSnappingClefKey] = useState<boolean>(false);
  const [showClefKeyTable, setShowClefKeyTable] = useState<boolean>(true);
  const [scoreConcertFifths, setScoreConcertFifths] = useState<number>(0);
  const [pageDividers, setPageDividers] = useState<Record<number, PageDividerLayout>>({});
  const [draggingDividerIdx, setDraggingDividerIdx] = useState<number | null>(null);
  const [hoveredDividerIdx, setHoveredDividerIdx] = useState<number | null>(null);
  const [hoveredSliceIdx, setHoveredSliceIdx] = useState<number | null>(null);
  const [draggingVerticalDividerIdx, setDraggingVerticalDividerIdx] = useState<number | null>(null);
  const [hoveredVerticalDividerIdx, setHoveredVerticalDividerIdx] = useState<number | null>(null);
  const [hoveredMeasureColIdx, setHoveredMeasureColIdx] = useState<number | null>(null);
  const [syncedBannerText, setSyncedBannerText] = useState<string | null>(null);

  // Stage 3: Partifi Measure Grid & Stitched Strips Preview
  const [stage3ViewMode, setStage3ViewMode] = useState<Stage3ViewMode>('grid_and_strips');
  const [selectedStripPartId, setSelectedStripPartId] = useState<number>(1);
  const [stitchAllPages, setStitchAllPages] = useState<boolean>(true);
  const [stitchedStrips, setStitchedStrips] = useState<StitchedInstrumentStrip[]>([]);
  const [isBuildingStrips, setIsBuildingStrips] = useState<boolean>(false);
  const [draggingStage3StripBarline, setDraggingStage3StripBarline] = useState<{
    pageNum: number;
    barIdx: number;
  } | null>(null);
  const [addingBarlineOnStage3Page, setAddingBarlineOnStage3Page] = useState<number | null>(null);

  // Custom barlines overrides per strip (if modified on a strip in Stage 4)
  const [customBarlinesByStripKey, setCustomBarlinesByStripKey] = useState<Record<string, number[]>>({});

  // Built-in homr OMR transcription state (Step 5 MusicXML + Full Score Merger)
  const [transcribingKeys, setTranscribingKeys] = useState<Record<string, boolean>>({});
  const [transcribingStatusByKey, setTranscribingStatusByKey] = useState<Record<string, string>>({});
  const [homrResultsByKey, setHomrResultsByKey] = useState<Record<string, HomrTranscriptionEntry>>({});
  const [homrErrorsByKey, setHomrErrorsByKey] = useState<Record<string, string>>({});
  const [expandedXmlKeys, setExpandedXmlKeys] = useState<Record<string, boolean>>({});
  const [isTranscribingAllParts, setIsTranscribingAllParts] = useState<boolean>(false);
  const [transcribeAllProgress, setTranscribeAllProgress] = useState<{
    currentPartIdx: number;
    totalParts: number;
    currentPartName: string;
    detail: string;
  } | null>(null);
  const [appMode, setAppMode] = useState<'orchestral' | 'solo'>('orchestral');
  const [isSoloTranscribing, setIsSoloTranscribing] = useState<boolean>(false);
  const [soloKillSignal, setSoloKillSignal] = useState<number>(0);
  const [isExportingZip, setIsExportingZip] = useState<boolean>(false);

  // Saved Score Projects & Optional Google Cloud Account state (Hybrid Firestore + IndexedDB)
  const [savedProjects, setSavedProjects] = useState<SavedOrchestralProjectSummary[]>([]);
  const [currentProjectId, setCurrentProjectId] = useState<string | null>(null);
  const [projectCreatedAt, setProjectCreatedAt] = useState<number>(Date.now());
  const [isSavingProject, setIsSavingProject] = useState<boolean>(false);
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);
  const [resumingProjectId, setResumingProjectId] = useState<string | null>(null);
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [isAuthReady, setIsAuthReady] = useState<boolean>(false);
  const [isSigningIn, setIsSigningIn] = useState<boolean>(false);
  const [isSyncingCloud, setIsSyncingCloud] = useState<boolean>(false);

  // Partitura Project Archive (.ptra) & Owner Lock state
  const [lockPtraToOwner, setLockPtraToOwner] = useState<boolean>(false);
  const [isExportingPtra, setIsExportingPtra] = useState<boolean>(false);
  const [exportingSavedPtraId, setExportingSavedPtraId] = useState<string | null>(null);
  const [isImportingPtra, setIsImportingPtra] = useState<boolean>(false);
  const [soloDraftReloadSignal, setSoloDraftReloadSignal] = useState<number>(0);

  // On-call Studio Desk AI Assistant state (hidden by default unless selected)
  const [isStudioDeskOpen, setIsStudioDeskOpen] = useState<boolean>(false);
  const soloAssistantBridgeRef = useRef<SoloAssistantBridge | null>(null);
  const [deferredPwaPrompt, setDeferredPwaPrompt] = useState<any>(null);
  const [showPwaInstallGuide, setShowPwaInstallGuide] = useState<boolean>(false);
  const [pwaUrlCopied, setPwaUrlCopied] = useState<boolean>(false);
  const pwaUrlInputRef = useRef<HTMLInputElement>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const ptraInputRef = useRef<HTMLInputElement>(null);
  const soloFileInputRef = useRef<HTMLInputElement>(null);
  const currentFileBlobRef = useRef<Blob | null>(null);
  const partRowRefs = useRef<Record<number, HTMLTableRowElement | null>>({});
  const stage2CanvasRef = useRef<HTMLDivElement>(null);
  const sliceRowRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const measureColRowRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const cancelAllPartsRef = useRef<boolean>(false);
  const activeJobIdsByKeyRef = useRef<Map<string, string>>(new Map());
  const cancelledKeysRef = useRef<Set<string>>(new Set());
  const pageDividersRef = useRef<Record<number, PageDividerLayout>>({});

  // Global keyboard shortcut (Cmd/Ctrl + K or Cmd/Ctrl + J) to toggle the on-call Studio Desk
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && (e.key.toLowerCase() === 'k' || e.key.toLowerCase() === 'j')) {
        e.preventDefault();
        setIsStudioDeskOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, []);

  useEffect(() => {
    pageDividersRef.current = pageDividers;
  }, [pageDividers]);

  useEffect(() => {
    if (!currentUser && lockPtraToOwner) {
      setLockPtraToOwner(false);
    }
  }, [currentUser, lockPtraToOwner]);

  const sortedIncludedPages = useMemo(() => {
    const maxP = analysisResult?.pageCount || pdfSession?.pageCount || 1;
    const valid = Array.from(
      new Set(includedPages.filter((p) => Number.isInteger(p) && p >= 1 && p <= maxP))
    ).sort((a, b) => a - b);
    if (valid.length > 0) return valid;
    const fallback = Math.max(1, Math.min(maxP, primaryMusicPage || 1));
    return [fallback];
  }, [includedPages, analysisResult?.pageCount, pdfSession?.pageCount, primaryMusicPage]);

  // Progressively load lightweight page thumbnails for the Pre-process page selector
  useEffect(() => {
    if (!pdfSession) {
      setPageThumbnails({});
      return;
    }
    let cancelled = false;
    const loadThumbnails = async () => {
      if (renderedPage) {
        setPageThumbnails((prev) => ({
          ...prev,
          [renderedPage.pageNumber]: renderedPage.fullPageImage,
        }));
      }
      for (let p = 1; p <= pdfSession.pageCount; p++) {
        if (cancelled) return;
        try {
          const thumbUrl = await pdfSession.getPageThumbnail(p);
          if (!cancelled && thumbUrl) {
            setPageThumbnails((prev) => (prev[p] ? prev : { ...prev, [p]: thumbUrl }));
          }
        } catch {
          // ignore individual page thumbnail render failure
        }
      }
    };
    void loadThumbnails();
    return () => {
      cancelled = true;
    };
  }, [pdfSession, renderedPage]);

  const toggleIncludedPage = useCallback(
    (pageNumber: number) => {
      setIncludedPages((prev) => {
        const set = new Set(prev);
        if (set.has(pageNumber)) {
          if (set.size <= 1) {
            setErrorMessage('At least one page must remain selected for processing.');
            return prev;
          }
          set.delete(pageNumber);
        } else {
          set.add(pageNumber);
        }
        return Array.from(set).sort((a, b) => a - b);
      });
    },
    []
  );

  const applyIncludedPageRange = useCallback(
    (fromPageRaw: number, toPageRaw: number) => {
      const maxP = analysisResult?.pageCount || pdfSession?.pageCount || 1;
      const start = Math.max(1, Math.min(maxP, Math.min(fromPageRaw, toPageRaw)));
      const end = Math.max(1, Math.min(maxP, Math.max(fromPageRaw, toPageRaw)));
      const next: number[] = [];
      for (let p = start; p <= end; p++) {
        next.push(p);
      }
      if (next.length > 0) {
        setIncludedPages(next);
        setRangeStartInput(String(start));
        setRangeEndInput(String(end));
        setFocusedPreprocessPage(start);
      }
    },
    [analysisResult?.pageCount, pdfSession?.pageCount]
  );

  const refreshSavedProjectsList = useCallback(async () => {
    try {
      const list = await listOrchestralProjectSummaries();
      setSavedProjects(list);
    } catch {
      // IndexedDB or Firestore unavailable
    }
  }, []);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      setCurrentUser(user);
      setIsAuthReady(true);
      void refreshSavedProjectsList();
    });
    return () => unsubscribe();
  }, [refreshSavedProjectsList]);

  useEffect(() => {
    if (isAuthReady) {
      void refreshSavedProjectsList();
    }
  }, [isAuthReady, refreshSavedProjectsList]);

  const handleGoogleSignIn = useCallback(async () => {
    if (isSigningIn) return;
    setIsSigningIn(true);
    setErrorMessage(null);
    try {
      const user = await signInWithGooglePopup();
      const syncedCount = await syncAllLocalProjectsToCloud();
      await refreshSavedProjectsList();
      setSyncedBannerText(
        syncedCount > 0
          ? `Signed in as ${user.displayName || user.email} · synced ${syncedCount} local project(s) to Google Cloud.`
          : `Signed in as ${user.displayName || user.email} · cloud project saves enabled.`
      );
      window.setTimeout(() => setSyncedBannerText(null), 4000);
    } catch (err: any) {
      if (err?.code !== 'auth/popup-closed-by-user') {
        setErrorMessage(
          err?.message || 'Google sign-in could not be completed. Local browser saves remain active.'
        );
      }
    } finally {
      setIsSigningIn(false);
    }
  }, [isSigningIn, refreshSavedProjectsList]);

  const handleGoogleSignOut = useCallback(async () => {
    try {
      await signOutGoogleUser();
      await refreshSavedProjectsList();
      setSyncedBannerText('Signed out of Google Account · using local browser project saves.');
      window.setTimeout(() => setSyncedBannerText(null), 3500);
    } catch (err: any) {
      setErrorMessage(err?.message || 'Could not sign out.');
    }
  }, [refreshSavedProjectsList]);

  const handleSyncLocalToCloud = useCallback(async () => {
    if (!currentUser || isSyncingCloud) return;
    setIsSyncingCloud(true);
    setErrorMessage(null);
    try {
      const count = await syncAllLocalProjectsToCloud();
      await refreshSavedProjectsList();
      setSyncedBannerText(
        count > 0
          ? `Synced ${count} browser project(s) to your Google Cloud account.`
          : 'All local browser projects are already synced to Google Cloud.'
      );
      window.setTimeout(() => setSyncedBannerText(null), 3500);
    } catch (err: any) {
      setErrorMessage(err?.message || 'Failed to sync local projects to Google Cloud.');
    } finally {
      setIsSyncingCloud(false);
    }
  }, [currentUser, isSyncingCloud, refreshSavedProjectsList]);

  const isOrchestralTranscribing =
    isTranscribingAllParts || Object.keys(transcribingKeys).length > 0;

  const handleCancelOrchestralKey = useCallback(async (resultKey: string) => {
    cancelledKeysRef.current.add(resultKey);
    const jobId = activeJobIdsByKeyRef.current.get(resultKey);
    activeJobIdsByKeyRef.current.delete(resultKey);
    setTranscribingKeys((prev) => {
      const next = { ...prev };
      delete next[resultKey];
      return next;
    });
    setTranscribingStatusByKey((prev) => {
      const next = { ...prev };
      delete next[resultKey];
      return next;
    });
    try {
      if (jobId) {
        await fetch(`/api/homr/jobs/${encodeURIComponent(jobId)}/cancel`, {
          method: 'POST',
        });
      } else {
        await fetch('/api/homr/kill-all', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ engine: 'orchestral' }),
        });
      }
    } catch {
      // Ignore network errors during emergency stop
    }
  }, []);

  const handleKillAllTranscriptions = useCallback(
    async (scope: 'all' | 'orchestral' | 'solo' = 'all') => {
      if (scope === 'all' || scope === 'orchestral') {
        cancelAllPartsRef.current = true;
        for (const k of Object.keys(transcribingKeys)) {
          cancelledKeysRef.current.add(k);
        }
        for (const k of activeJobIdsByKeyRef.current.keys()) {
          cancelledKeysRef.current.add(k);
        }
        activeJobIdsByKeyRef.current.clear();
        setTranscribingKeys({});
        setTranscribingStatusByKey({});
        setIsTranscribingAllParts(false);
        setTranscribeAllProgress(null);
      }
      if (scope === 'all' || scope === 'solo') {
        setSoloKillSignal((n) => n + 1);
      }
      try {
        await fetch('/api/homr/kill-all', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ engine: scope }),
        });
      } catch {
        // Ignore network errors during emergency stop
      }
    },
    [transcribingKeys]
  );

  const buildPartXmlMetadata = useCallback(
    (part: IdentifiedPart, concertFifthsOverride?: number): PartXmlMetadata => ({
      staveIndex: part.staveIndex,
      name: part.name,
      shortName: part.shortName,
      section: part.section,
      clef: part.clef,
      transposition: part.transposition,
      percussionPreset: part.percussionPreset || inferPercussionPresetId(part),
      concertFifths: concertFifthsOverride ?? scoreConcertFifths,
      scoreTitle: analysisResult?.title,
      composer: analysisResult?.composer,
      timeSignature: analysisResult?.timeSignature,
    }),
    [analysisResult, scoreConcertFifths]
  );

  // Re-apply verified MusicXML metadata/written key/transpose/percussion preset whenever Concert Key or Part metadata changes
  useEffect(() => {
    if (!analysisResult) return;
    const partLookup = new Map<number, IdentifiedPart>(
      analysisResult.parts.map((p) => [p.staveIndex, p])
    );
    setHomrResultsByKey((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      let changed = false;
      const next: Record<string, HomrTranscriptionEntry> = { ...prev };
      for (const k of keys) {
        const entry = prev[k];
        if (!entry || !entry.partId || !entry.rawMusicxml) continue;
        const part = partLookup.get(entry.partId);
        if (!part) continue;
        const presetId = part.percussionPreset || inferPercussionPresetId(part);
        const updatedXml = postProcessPartMusicXml(
          entry.rawMusicxml,
          buildPartXmlMetadata(part, scoreConcertFifths)
        );
        if (
          updatedXml !== entry.musicxml ||
          (entry.summary.isUnpitched && entry.summary.percussionPresetId !== presetId)
        ) {
          next[k] = {
            ...entry,
            musicxml: updatedXml,
            summary: summarizeMusicXml(updatedXml, 0, presetId),
          };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [scoreConcertFifths, analysisResult, buildPartXmlMetadata]);

  const handleUpdatePartTransposition = useCallback(
    (staveIndex: number, nextTransposition: string) => {
      if (!analysisResult) return;
      const updatedParts = analysisResult.parts.map((p) =>
        p.staveIndex === staveIndex ? { ...p, transposition: nextTransposition } : p
      );
      const updatedAnalysis: ScoreAnalysisResult = {
        ...analysisResult,
        parts: updatedParts,
      };
      setAnalysisResult(updatedAnalysis);

      const updatedPartsMap = new Map<number, IdentifiedPart>(
        updatedParts.map((p) => [p.staveIndex, p])
      );
      setPageDividers((prev) => {
        const nextPages: Record<number, PageDividerLayout> = {};
        for (const [pageKey, state] of Object.entries(prev)) {
          const concertF = state.concertFifths ?? scoreConcertFifths;
          const m1StartX = state.verticalDividers[0] ?? state.systemLeftX + 55;
          const derivedHeaders = deriveStaveHeadersFromConcertKey({
            concertFifths: concertF,
            slicePartIds: state.slicePartIds,
            partsById: updatedPartsMap,
            dividers: state.dividers,
            systemLeftX: state.systemLeftX,
            m1StartX,
            hasEnsembleTimeSignature: state.hasEnsembleTimeSignature ?? false,
          });
          nextPages[Number(pageKey)] = {
            ...state,
            staveHeaders: derivedHeaders,
          };
        }
        return nextPages;
      });
    },
    [analysisResult, scoreConcertFifths]
  );

  const handleUpdatePartPercussionPreset = useCallback(
    (staveIndex: number, nextPresetId: string) => {
      if (!analysisResult) return;
      const updatedParts = analysisResult.parts.map((p) =>
        p.staveIndex === staveIndex
          ? {
              ...p,
              clef: 'percussion' as const,
              transposition: 'Unpitched Percussion',
              percussionPreset: nextPresetId,
            }
          : p
      );
      setAnalysisResult({
        ...analysisResult,
        parts: updatedParts,
      });
    },
    [analysisResult]
  );

  const runHomrTranscription = useCallback(
    async (
      resultKey: string,
      images: string[],
      filenameStem: string,
      partMeta?: IdentifiedPart | null,
      onBatchProgress?: (batchIndex: number, totalBatches: number) => void,
      measureCounts?: number[]
    ): Promise<HomrTranscriptionEntry | null> => {
      if (images.length === 0) return null;
      setTranscribingKeys((prev) => ({ ...prev, [resultKey]: true }));
      setHomrErrorsByKey((prev) => {
        const next = { ...prev };
        delete next[resultKey];
        return next;
      });

      cancelledKeysRef.current.delete(resultKey);
      const BATCH_SIZE = 4;
      const totalBatches = Math.ceil(images.length / BATCH_SIZE);
      const startedAt = Date.now();
      const timeSignature = analysisResult?.timeSignature || '4/4';

      try {
        const batchXmls: string[] = [];
        let totalFallbackSystems = 0;
        let cumulativeMeasureOffset = 0;
        const aggregatedRhythmCheck: RhythmCheckSummary = {
          edits: [],
          warnings: [],
          checkedMeasures: 0,
          balancedMeasures: 0,
        };

        for (let b = 0; b < totalBatches; b++) {
          if (cancelledKeysRef.current.has(resultKey)) {
            return null;
          }
          const startIdx = b * BATCH_SIZE;
          const batchSlice = images.slice(startIdx, startIdx + BATCH_SIZE);
          const batchMeasureCounts = measureCounts
            ? measureCounts.slice(startIdx, startIdx + BATCH_SIZE)
            : undefined;
          const batchLabel =
            totalBatches > 1
              ? `Batch ${b + 1}/${totalBatches} (systems ${startIdx + 1}–${startIdx + batchSlice.length})...`
              : `Reading ${batchSlice.length} ${batchSlice.length === 1 ? 'system' : 'systems'}...`;

          setTranscribingStatusByKey((prev) => ({ ...prev, [resultKey]: batchLabel }));
          onBatchProgress?.(b + 1, totalBatches);

          const paddedImages = await Promise.all(batchSlice.map((src) => padStripForHomr(src)));
          if (cancelledKeysRef.current.has(resultKey)) {
            return null;
          }

          let batchResult: any = null;
          for (let batchAttempt = 0; batchAttempt < 3 && !batchResult; batchAttempt++) {
            if (cancelledKeysRef.current.has(resultKey)) return null;

            // Submit non-blocking background job so long CPU transcriptions never hit 60s reverse-proxy timeouts
            let created: { ok: boolean; status: number; data: any } = { ok: false, status: 0, data: {} };
            for (let attempt = 0; attempt < 5; attempt++) {
              try {
                const createResp = await fetch('/api/homr/jobs', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    images: paddedImages,
                    filenameStem: totalBatches > 1 ? `${filenameStem}_b${b + 1}` : filenameStem,
                    measureCounts: batchMeasureCounts,
                    timeSignature,
                  }),
                });
                created = await safeParseJsonResponse(createResp);
                if (
                  created.ok ||
                  (created.status !== 429 &&
                    created.status !== 502 &&
                    created.status !== 503 &&
                    created.status !== 504)
                ) {
                  break;
                }
              } catch {
                // network hiccup — retry
              }
              if (cancelledKeysRef.current.has(resultKey)) return null;
              await new Promise((r) => setTimeout(r, 2500 + attempt * 2000));
            }
            if (!created.ok || !created.data?.jobId) {
              if (batchAttempt < 2) {
                await new Promise((r) => setTimeout(r, 3000));
                continue;
              }
              throw new Error(
                created.data?.message || `Could not start homr job (HTTP ${created.status}).`
              );
            }

            const jobId = String(created.data.jobId);
            activeJobIdsByKeyRef.current.set(resultKey, jobId);
            if (cancelledKeysRef.current.has(resultKey)) {
              void fetch(`/api/homr/jobs/${encodeURIComponent(jobId)}/cancel`, {
                method: 'POST',
              }).catch(() => {});
              return null;
            }

            const batchStartedAt = Date.now();
            const deadline = batchStartedAt + 240_000;
            let consecutiveTransientErrors = 0;
            let extraBackoffMs = 0;
            let isFirstPoll = true;
            let shouldResubmitBatch = false;

            while (Date.now() < deadline) {
              if (cancelledKeysRef.current.has(resultKey)) {
                return null;
              }
              const preWaitMs = (isFirstPoll ? 150 : 900) + extraBackoffMs;
              isFirstPoll = false;
              extraBackoffMs = 0;
              if (preWaitMs > 0) {
                await new Promise((r) => setTimeout(r, preWaitMs));
              }
              if (cancelledKeysRef.current.has(resultKey)) {
                return null;
              }
              let pollResp: Response;
              let polled: { ok: boolean; status: number; data: any };
              try {
                pollResp = await fetch(`/api/homr/jobs/${encodeURIComponent(jobId)}?waitMs=4000`);
                polled = await safeParseJsonResponse(pollResp);
              } catch {
                consecutiveTransientErrors++;
                if (consecutiveTransientErrors >= 14) {
                  shouldResubmitBatch = true;
                  break;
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
                      : Math.min(10_000, 2500 + consecutiveTransientErrors * 1500);
                  continue;
                }
                if (
                  (polled.status === 502 || polled.status === 503 || polled.status === 504) &&
                  consecutiveTransientErrors < 16
                ) {
                  consecutiveTransientErrors++;
                  extraBackoffMs = 2000;
                  continue;
                }
                if (
                  (polled.status === 404 && polled.data?.code === 'JOB_NOT_FOUND') ||
                  polled.status === 502 ||
                  polled.status === 503 ||
                  polled.status === 504
                ) {
                  // Server restarted or proxy dropped — re-submit batch (completed strips load in <1ms from disk cache)
                  shouldResubmitBatch = true;
                  break;
                }
                throw new Error(
                  polled.data?.message || `Lost connection to homr job (HTTP ${polled.status}).`
                );
              }
              consecutiveTransientErrors = 0;

              if (polled.data?.status === 'cancelled') {
                return null;
              }
              if (polled.data?.status === 'completed' && polled.data?.result) {
                batchResult = polled.data.result;
                break;
              }
              if (polled.data?.status === 'failed') {
                throw new Error(polled.data?.error || 'homr transcription failed.');
              }
            }

            activeJobIdsByKeyRef.current.delete(resultKey);
            if (shouldResubmitBatch && batchAttempt < 2) {
              await new Promise((r) => setTimeout(r, 2000));
              continue;
            }
          }

          if (!batchResult) {
            throw new Error(
              'homr batch timed out after 4 minutes. Try transcribing one system at a time.'
            );
          }

          const batchXml = String(batchResult.musicxml || '');
          batchXmls.push(batchXml);
          totalFallbackSystems += Number(batchResult.fallbackSystemsCount) || 0;

          const rc = batchResult.rhythmCheck as RhythmCheckSummary | undefined;
          if (rc) {
            if (Array.isArray(rc.edits)) {
              for (const ed of rc.edits) {
                aggregatedRhythmCheck.edits.push({
                  measure: cumulativeMeasureOffset + (Number(ed.measure) || 1),
                  summary: String(ed.summary || ''),
                });
              }
            }
            if (Array.isArray(rc.warnings)) {
              for (const wn of rc.warnings) {
                aggregatedRhythmCheck.warnings.push({
                  measure: cumulativeMeasureOffset + (Number(wn.measure) || 1),
                  summary: String(wn.summary || ''),
                });
              }
            }
            aggregatedRhythmCheck.checkedMeasures += Number(rc.checkedMeasures) || 0;
            aggregatedRhythmCheck.balancedMeasures += Number(rc.balancedMeasures) || 0;
          }
          cumulativeMeasureOffset += summarizeMusicXml(batchXml).measureCount;
        }

        if (cancelledKeysRef.current.has(resultKey)) {
          return null;
        }

        const rawMergedXml =
          batchXmls.length > 1 ? concatenateBatchMusicXmls(batchXmls) : batchXmls[0] || '';

        const finalXml = partMeta
          ? postProcessPartMusicXml(rawMergedXml, buildPartXmlMetadata(partMeta))
          : rawMergedXml;

        const summary = summarizeMusicXml(
          finalXml,
          0,
          partMeta ? partMeta.percussionPreset || inferPercussionPresetId(partMeta) : undefined
        );
        const entry: HomrTranscriptionEntry = {
          filename: `${filenameStem}.musicxml`,
          rawMusicxml: summary.isUnpitched ? rawMergedXml : finalXml,
          musicxml: finalXml,
          partId: partMeta?.staveIndex,
          pagesProcessed: images.length,
          elapsedMs: Date.now() - startedAt,
          fallbackSystemsCount: totalFallbackSystems,
          rhythmCheck: aggregatedRhythmCheck,
          manualEditsCount: 0,
          summary,
        };

        setHomrResultsByKey((prev) => ({
          ...prev,
          [resultKey]: entry,
        }));
        return entry;
      } catch (err: any) {
        if (!cancelledKeysRef.current.has(resultKey)) {
          setHomrErrorsByKey((prev) => ({
            ...prev,
            [resultKey]: err?.message || 'Failed to transcribe with homr.',
          }));
        }
        return null;
      } finally {
        activeJobIdsByKeyRef.current.delete(resultKey);
        cancelledKeysRef.current.delete(resultKey);
        setTranscribingKeys((prev) => {
          const next = { ...prev };
          delete next[resultKey];
          return next;
        });
        setTranscribingStatusByKey((prev) => {
          const next = { ...prev };
          delete next[resultKey];
          return next;
        });
      }
    },
    [analysisResult?.timeSignature, buildPartXmlMetadata]
  );

  const handleSaveMeasureTextEdit = useCallback(
    (entryKey: string, measureNumber: string, editedText: string): string | null => {
      const existing = homrResultsByKey[entryKey];
      if (!existing) return 'Transcription entry not found.';

      const activePresetId = existing.summary.percussionPresetId;
      const editedFinal = applyMeasureTextEdit(
        existing.musicxml,
        measureNumber,
        editedText,
        0,
        activePresetId
      );
      if (!editedFinal.ok) {
        return editedFinal.error;
      }

      // Keep rawMusicxml synchronized with clef-normalized pitches on pitched parts so switching
      // Concert Key or exporting Full Score later preserves the user's edited notes without double-shifting.
      let nextRawXml = editedFinal.xml;
      if (existing.summary.isUnpitched) {
        const editedRaw = applyMeasureTextEdit(
          existing.rawMusicxml,
          measureNumber,
          editedText,
          0,
          activePresetId
        );
        nextRawXml = editedRaw.ok ? editedRaw.xml : existing.rawMusicxml;
      }
      const nextSummary = summarizeMusicXml(editedFinal.xml, 0, activePresetId);

      setHomrResultsByKey((prev) => {
        const curr = prev[entryKey];
        if (!curr) return prev;
        return {
          ...prev,
          [entryKey]: {
            ...curr,
            rawMusicxml: nextRawXml,
            musicxml: editedFinal.xml,
            manualEditsCount: (curr.manualEditsCount || 0) + 1,
            summary: nextSummary,
          },
        };
      });
      return null;
    },
    [homrResultsByKey]
  );

  // Extract Partifi horizontal strips for any instrument part across the active page scope
  const extractStripsForPart = useCallback(
    async (
      targetPart: IdentifiedPart,
      allPages: boolean
    ): Promise<StitchedInstrumentStrip[]> => {
      if (!pdfSession || !analysisResult) return [];

      const pagesToExtract: number[] = allPages ? [...sortedIncludedPages] : [stage2PageNum];

      const collected: StitchedInstrumentStrip[] = [];
      const newlyInitializedLayouts: Record<number, PageDividerLayout> = {};
      const layoutSnapshot = pageDividersRef.current;

      for (const pNum of pagesToExtract) {
        try {
          const pageData = await pdfSession.getRenderedPage(pNum);
          let layout = layoutSnapshot[pNum] || newlyInitializedLayouts[pNum];
          if (!layout) {
            const auto = computeAutoDividersFromStaves(
              pNum,
              primaryMusicPage,
              pageData.detectedStaveBands,
              pageData.leftMarginLines,
              analysisResult.parts,
              pageData.detectedVerticalDividers,
              pageData.detectedSystemLeftX
            );
            layout = {
              pageNumber: pNum,
              dividers: auto.dividers,
              slicePartIds: auto.slicePartIds,
              verticalDividers: auto.verticalDividers,
              systemLeftX: auto.systemLeftX,
              staveHeaders: pageData.detectedStaveHeaders ?? [],
              hasEnsembleTimeSignature: pageData.detectedHasTimeSignature ?? false,
            };
            newlyInitializedLayouts[pNum] = layout;
          }

          for (let sIdx = 0; sIdx < layout.dividers.length - 1; sIdx++) {
            if (layout.slicePartIds[sIdx] === targetPart.staveIndex) {
              const ymin = layout.dividers[sIdx];
              const ymax = layout.dividers[sIdx + 1];
              const croppedUrl = await cropHorizontalStaveStrip(
                pageData.fullPageImage,
                ymin,
                ymax
              );
              collected.push({
                pageNumber: pNum,
                sliceIndex: sIdx,
                staveIndex: targetPart.staveIndex,
                partName: targetPart.name,
                shortName: targetPart.shortName,
                ymin,
                ymax,
                imageDataUrl: croppedUrl,
              });
            }
          }
        } catch (e) {
          console.warn(`Could not extract strip on page ${pNum} for ${targetPart.name}:`, e);
        }
      }

      if (Object.keys(newlyInitializedLayouts).length > 0) {
        pageDividersRef.current = { ...newlyInitializedLayouts, ...pageDividersRef.current };
        setPageDividers((prev) => ({ ...newlyInitializedLayouts, ...prev }));
      }

      return collected;
    },
    [pdfSession, analysisResult, primaryMusicPage, stage2PageNum, sortedIncludedPages]
  );

  // Sequentially transcribe all parts in score order so they can be merged into one full-score MusicXML
  const handleTranscribeAllParts = useCallback(async () => {
    if (!analysisResult || !pdfSession || isTranscribingAllParts) return;

    cancelAllPartsRef.current = false;
    setIsTranscribingAllParts(true);
    const totalParts = analysisResult.parts.length;

    try {
      // Queue only untranscribed parts so we can overlap slicing the next part while homr runs
      const pendingParts = analysisResult.parts
        .map((part, idx) => ({ part, idx, partKey: `part-${part.staveIndex}` }))
        .filter((item) => !homrResultsByKey[item.partKey]);

      let prefetchedStripsPromise: Promise<StitchedInstrumentStrip[]> | null = null;

      for (let qIdx = 0; qIdx < pendingParts.length; qIdx++) {
        if (cancelAllPartsRef.current) break;
        const { part, idx, partKey } = pendingParts[qIdx];

        setSelectedStripPartId(part.staveIndex);
        setTranscribeAllProgress({
          currentPartIdx: idx + 1,
          totalParts,
          currentPartName: part.name,
          detail: 'Slicing strips...',
        });

        const strips = prefetchedStripsPromise
          ? await prefetchedStripsPromise
          : await extractStripsForPart(part, stitchAllPages);
        prefetchedStripsPromise = null;

        if (cancelAllPartsRef.current) break;

        // Overlap browser strip slicing for the next pending part while the server runs homr
        const nextItem = pendingParts[qIdx + 1];
        if (nextItem && !cancelAllPartsRef.current) {
          prefetchedStripsPromise = extractStripsForPart(nextItem.part, stitchAllPages).catch(
            () => []
          );
        }

        if (strips.length === 0) {
          setHomrErrorsByKey((prev) => ({
            ...prev,
            [partKey]: `No stave slices assigned to ${part.name} in the selected page range.`,
          }));
          continue;
        }

        const safePartName = (part.shortName || `part_${part.staveIndex}`)
          .replace(/[^a-zA-Z0-9_-]+/g, '_')
          .slice(0, 40);

        const stripMeasureCounts = strips.map((s) =>
          Math.max(1, (pageDividersRef.current[s.pageNumber]?.verticalDividers?.length ?? 5) - 1)
        );

        await runHomrTranscription(
          partKey,
          strips.map((s) => s.imageDataUrl),
          `${safePartName}_homr`,
          part,
          (batchNum, totalBatches) => {
            setTranscribeAllProgress({
              currentPartIdx: idx + 1,
              totalParts,
              currentPartName: part.name,
              detail:
                totalBatches > 1
                  ? `Batch ${batchNum}/${totalBatches} (${strips.length} systems)`
                  : `Reading ${strips.length} ${strips.length === 1 ? 'system' : 'systems'}...`,
            });
          },
          stripMeasureCounts
        );
      }
    } finally {
      setIsTranscribingAllParts(false);
      setTranscribeAllProgress(null);
      cancelAllPartsRef.current = false;
    }
  }, [
    analysisResult,
    pdfSession,
    isTranscribingAllParts,
    homrResultsByKey,
    extractStripsForPart,
    stitchAllPages,
    runHomrTranscription,
  ]);

  // Memoized combined multi-part orchestral full-score MusicXML from all transcribed parts
  const combinedFullScore = useMemo<FullScoreMergeResult | null>(() => {
    if (!analysisResult) return null;
    const readyEntries = analysisResult.parts
      .map((part) => {
        const res = homrResultsByKey[`part-${part.staveIndex}`];
        if (!res || !res.musicxml) return null;
        return {
          part: buildPartXmlMetadata(part, scoreConcertFifths),
          musicxml: res.rawMusicxml || res.musicxml,
        };
      })
      .filter((x): x is { part: PartXmlMetadata; musicxml: string } => Boolean(x));

    if (readyEntries.length === 0) return null;

    return mergePartMusicXmlsToFullScore(readyEntries, {
      title: analysisResult.title,
      composer: analysisResult.composer,
      concertFifths: scoreConcertFifths,
      timeSignature: analysisResult.timeSignature,
    });
  }, [analysisResult, homrResultsByKey, scoreConcertFifths, buildPartXmlMetadata]);

  const transcribedIndividualParts = useMemo(() => {
    if (!analysisResult) return [];
    return analysisResult.parts
      .map((part) => {
        const res = homrResultsByKey[`part-${part.staveIndex}`];
        if (!res || !res.musicxml) return null;
        return {
          staveIndex: part.staveIndex,
          name: part.name,
          shortName: part.shortName,
          musicxml: res.musicxml,
        };
      })
      .filter(
        (x): x is { staveIndex: number; name: string; shortName: string; musicxml: string } =>
          Boolean(x)
      );
  }, [analysisResult, homrResultsByKey]);

  const handleDownloadPartsZip = useCallback(async () => {
    if (!analysisResult || transcribedIndividualParts.length === 0 || isExportingZip) return;
    setIsExportingZip(true);
    try {
      const { fileCount, zipName } = await downloadOrchestralBundleZip({
        title: analysisResult.title,
        composer: analysisResult.composer,
        keyLabel: formatFifthsLabel(scoreConcertFifths),
        timeSignature: analysisResult.timeSignature,
        fullScore:
          combinedFullScore && combinedFullScore.partCount >= 2
            ? {
                filename: combinedFullScore.filename,
                musicxml: combinedFullScore.musicxml,
              }
            : null,
        parts: transcribedIndividualParts,
      });
      setSyncedBannerText(`Exported ${zipName} (${fileCount} files: MusicXML + MIDI).`);
      window.setTimeout(() => setSyncedBannerText(null), 4000);
    } catch (err: any) {
      setErrorMessage(err?.message || 'Could not build extracted parts ZIP bundle.');
    } finally {
      setIsExportingZip(false);
    }
  }, [
    analysisResult,
    transcribedIndividualParts,
    isExportingZip,
    scoreConcertFifths,
    combinedFullScore,
  ]);

  const handleSaveCurrentProject = useCallback(
    async (silent = false) => {
      if (!analysisResult || !currentFile) {
        return;
      }
      if (!renderedPage && !currentUser) {
        return;
      }
      const projectId =
        currentProjectId || `proj-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      if (!currentProjectId) {
        setCurrentProjectId(projectId);
      }
      const transcribedCount = analysisResult.parts.filter((p) =>
        Boolean(homrResultsByKey[`part-${p.staveIndex}`]?.musicxml)
      ).length;

      if (!silent) setIsSavingProject(true);
      try {
        const now = Date.now();
        const saveResult = await saveOrchestralProject({
          id: projectId,
          title: analysisResult.title,
          composer: analysisResult.composer,
          fileName: currentFile.name,
          fileSize: currentFile.size,
          fileType: currentFileBlobRef.current?.type || 'application/pdf',
          fileBlob: currentFileBlobRef.current,
          pageCount: analysisResult.pageCount,
          partsCount: analysisResult.parts.length,
          transcribedPartsCount: transcribedCount,
          activeStage,
          primaryMusicPage,
          includedPages: sortedIncludedPages,
          stage2PageNum,
          scoreConcertFifths,
          stitchAllPages,
          selectedStripPartId,
          analysisResult,
          renderedPageSnapshot: renderedPage
            ? {
                pageNumber: renderedPage.pageNumber,
                pageCount: renderedPage.pageCount,
                width: renderedPage.width,
                height: renderedPage.height,
                fullPageImage: renderedPage.fullPageImage,
                aiScanImage: renderedPage.aiScanImage,
                leftMarginLines: renderedPage.leftMarginLines,
                detectedStaveBands: renderedPage.detectedStaveBands,
                detectedVerticalDividers: renderedPage.detectedVerticalDividers,
                detectedSystemLeftX: renderedPage.detectedSystemLeftX,
                detectedStaveHeaders: renderedPage.detectedStaveHeaders,
                detectedHasTimeSignature: renderedPage.detectedHasTimeSignature,
                pdfMeta: renderedPage.pdfMeta,
              }
            : null,
          pageDividers,
          customBarlinesByStripKey,
          homrResultsByKey,
          createdAt: projectCreatedAt,
          updatedAt: now,
        });
        setLastSavedAt(now);
        await refreshSavedProjectsList();
        if (!silent) {
          const locationLabel =
            saveResult.savedCloud && saveResult.savedLocal
              ? 'to Google Cloud and local browser storage'
              : saveResult.savedCloud
              ? 'to Google Cloud'
              : 'locally in this browser';
          setSyncedBannerText(`Saved "${analysisResult.title}" ${locationLabel}.`);
          window.setTimeout(() => setSyncedBannerText(null), 3000);
        }
      } catch (err: any) {
        if (!silent) {
          setErrorMessage(err?.message || 'Could not save score project.');
        }
      } finally {
        if (!silent) setIsSavingProject(false);
      }
    },
    [
      analysisResult,
      renderedPage,
      currentFile,
      currentUser,
      currentProjectId,
      homrResultsByKey,
      activeStage,
      primaryMusicPage,
      sortedIncludedPages,
      stage2PageNum,
      scoreConcertFifths,
      stitchAllPages,
      selectedStripPartId,
      pageDividers,
      customBarlinesByStripKey,
      projectCreatedAt,
      refreshSavedProjectsList,
    ]
  );

  // Auto-save active Orchestral project whenever layout, key, stage, or transcriptions change
  useEffect(() => {
    if (!analysisResult || !currentFile) return;
    if (!renderedPage && !currentUser) return;
    const timer = window.setTimeout(() => {
      void handleSaveCurrentProject(true);
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [
    analysisResult,
    renderedPage,
    currentFile,
    currentUser,
    pageDividers,
    customBarlinesByStripKey,
    homrResultsByKey,
    scoreConcertFifths,
    activeStage,
    sortedIncludedPages,
    stage2PageNum,
    stitchAllPages,
    selectedStripPartId,
    handleSaveCurrentProject,
  ]);

  const restoreOrchestralProjectRecord = useCallback(
    async (saved: SavedOrchestralProjectRecord) => {
      if (saved.fileBlob && saved.renderedPageSnapshot) {
        const snap = saved.renderedPageSnapshot;
        const initialPageData: RenderedPageData = {
          pageNumber: snap.pageNumber,
          width: snap.width,
          height: snap.height,
          fullPageImage: snap.fullPageImage,
          leftMarginLines: snap.leftMarginLines || [],
          detectedStaveBands: snap.detectedStaveBands || [],
          detectedVerticalDividers: snap.detectedVerticalDividers || [],
          detectedSystemLeftX: snap.detectedSystemLeftX ?? 60,
          detectedStaveHeaders: snap.detectedStaveHeaders,
          detectedHasTimeSignature: snap.detectedHasTimeSignature,
        };

        const session = await openScorePdfSessionFromBlob(
          saved.fileBlob,
          saved.fileName,
          initialPageData
        );
        const restoredRenderedPage: FirstInstrumentPagePayload = {
          ...snap,
          session,
        };

        const restoredPrimary = saved.primaryMusicPage || snap.pageNumber || 1;
        const defaultIncluded: number[] = [];
        for (let p = restoredPrimary; p <= session.pageCount; p++) {
          defaultIncluded.push(p);
        }
        const restoredIncluded =
          Array.isArray(saved.includedPages) && saved.includedPages.length > 0
            ? saved.includedPages
            : defaultIncluded.length > 0
            ? defaultIncluded
            : [1];

        currentFileBlobRef.current = saved.fileBlob;
        setCurrentProjectId(saved.id);
        setProjectCreatedAt(saved.createdAt || Date.now());
        setLastSavedAt(saved.updatedAt);
        setCurrentFile({ name: saved.fileName, size: saved.fileSize });
        setPdfSession(session);
        setRenderedPage(restoredRenderedPage);
        setPrimaryMusicPage(restoredPrimary);
        setIncludedPages(restoredIncluded);
        setFocusedPreprocessPage(restoredIncluded[0] || restoredPrimary);
        setRangeStartInput(String(restoredIncluded[0] || restoredPrimary));
        setRangeEndInput(
          String(restoredIncluded[restoredIncluded.length - 1] || session.pageCount)
        );
        setAnalysisResult(saved.analysisResult);
        setScoreConcertFifths(saved.scoreConcertFifths ?? 0);
        setPageDividers(saved.pageDividers || {});
        pageDividersRef.current = saved.pageDividers || {};
        setCustomBarlinesByStripKey(saved.customBarlinesByStripKey || {});
        setHomrResultsByKey(saved.homrResultsByKey || {});
        setHomrErrorsByKey({});
        setExpandedXmlKeys({});
        setStitchAllPages(saved.stitchAllPages !== false);
        setSelectedStripPartId(
          saved.selectedStripPartId || saved.analysisResult?.parts?.[0]?.staveIndex || 1
        );
        setSelectedPartIndex(null);

        const targetStage = (saved.activeStage as ActiveStage) || 'stage0_preprocess';
        const targetPage = saved.stage2PageNum || restoredIncluded[0] || restoredPrimary;
        setStage2PageNum(targetPage);
        setActiveStage(targetStage);

        if (targetPage === snap.pageNumber) {
          setStage2PageData(initialPageData);
        } else {
          const pg = await session.getRenderedPage(targetPage);
          setStage2PageData(pg);
        }
      } else {
        // Project opened without the raw PDF binary (e.g., cloud-only or lightweight .ptra)
        currentFileBlobRef.current = null;
        setCurrentProjectId(saved.id);
        setProjectCreatedAt(saved.createdAt || Date.now());
        setLastSavedAt(saved.updatedAt);
        setCurrentFile({ name: saved.fileName, size: saved.fileSize });
        setPdfSession(null);
        setRenderedPage(null);
        setStage2PageData(null);
        setStitchedStrips([]);
        setPrimaryMusicPage(saved.primaryMusicPage || 1);
        setIncludedPages(saved.includedPages || [1]);
        setAnalysisResult(saved.analysisResult);
        setScoreConcertFifths(saved.scoreConcertFifths ?? 0);
        setPageDividers(saved.pageDividers || {});
        pageDividersRef.current = saved.pageDividers || {};
        setCustomBarlinesByStripKey(saved.customBarlinesByStripKey || {});
        setHomrResultsByKey(saved.homrResultsByKey || {});
        setHomrErrorsByKey({});
        setExpandedXmlKeys({});
        setStitchAllPages(saved.stitchAllPages !== false);
        setSelectedStripPartId(
          saved.selectedStripPartId || saved.analysisResult?.parts?.[0]?.staveIndex || 1
        );
        setSelectedPartIndex(null);
        setActiveStage('stage5_homr');
      }
    },
    []
  );

  const handleResumeSavedProject = useCallback(
    async (projectId: string) => {
      setResumingProjectId(projectId);
      setErrorMessage(null);
      try {
        const saved = await loadOrchestralProject(projectId);
        if (!saved) {
          setErrorMessage('Saved project could not be found in browser or cloud storage.');
          return;
        }
        await restoreOrchestralProjectRecord(saved);
        setSyncedBannerText(
          `Resumed "${saved.title}" (${Object.keys(saved.homrResultsByKey || {}).length}/${saved.partsCount} parts transcribed).`
        );
        window.setTimeout(() => setSyncedBannerText(null), 3500);
      } catch (err: any) {
        setErrorMessage(err?.message || 'Failed to reopen saved project.');
      } finally {
        setResumingProjectId(null);
      }
    },
    [restoreOrchestralProjectRecord]
  );

  const handleToggleOwnerLock = useCallback(() => {
    if (!currentUser) {
      setErrorMessage(
        'Sign in with your Google Account first to lock a .ptra file so only you can open it inside Partitura.'
      );
      void handleGoogleSignIn();
      return;
    }
    setLockPtraToOwner((prev) => {
      const next = !prev;
      setSyncedBannerText(
        next
          ? `Owner Lock ON: exported .ptra files are AES-256-GCM encrypted so only ${
              currentUser.email || 'your Google Account'
            } can open them.`
          : 'Owner Lock OFF: exported .ptra files can be opened by any Partitura user.'
      );
      window.setTimeout(() => setSyncedBannerText(null), 4000);
      return next;
    });
  }, [currentUser, handleGoogleSignIn]);

  const handleExportCurrentOrchestralPtra = useCallback(async () => {
    if (!analysisResult || !currentFile || isExportingPtra) return;
    if (lockPtraToOwner && !currentUser) {
      setErrorMessage('Sign in with your Google Account to export an Owner-Locked .ptra file.');
      void handleGoogleSignIn();
      return;
    }

    setIsExportingPtra(true);
    setErrorMessage(null);
    try {
      const projectId =
        currentProjectId || `proj-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const transcribedCount = analysisResult.parts.filter((p) =>
        Boolean(homrResultsByKey[`part-${p.staveIndex}`]?.musicxml)
      ).length;
      const now = Date.now();
      const record: SavedOrchestralProjectRecord = {
        id: projectId,
        title: analysisResult.title,
        composer: analysisResult.composer,
        fileName: currentFile.name,
        fileSize: currentFile.size,
        fileType: currentFileBlobRef.current?.type || 'application/pdf',
        fileBlob: currentFileBlobRef.current,
        pageCount: analysisResult.pageCount,
        partsCount: analysisResult.parts.length,
        transcribedPartsCount: transcribedCount,
        activeStage,
        primaryMusicPage,
        includedPages: sortedIncludedPages,
        stage2PageNum,
        scoreConcertFifths,
        stitchAllPages,
        selectedStripPartId,
        analysisResult,
        renderedPageSnapshot: renderedPage
          ? {
              pageNumber: renderedPage.pageNumber,
              pageCount: renderedPage.pageCount,
              width: renderedPage.width,
              height: renderedPage.height,
              fullPageImage: renderedPage.fullPageImage,
              aiScanImage: renderedPage.aiScanImage,
              leftMarginLines: renderedPage.leftMarginLines,
              detectedStaveBands: renderedPage.detectedStaveBands,
              detectedVerticalDividers: renderedPage.detectedVerticalDividers,
              detectedSystemLeftX: renderedPage.detectedSystemLeftX,
              detectedStaveHeaders: renderedPage.detectedStaveHeaders,
              detectedHasTimeSignature: renderedPage.detectedHasTimeSignature,
              pdfMeta: renderedPage.pdfMeta,
            }
          : null,
        pageDividers,
        customBarlinesByStripKey,
        homrResultsByKey,
        createdAt: projectCreatedAt,
        updatedAt: now,
      };

      const exported = await exportOrchestralPtraArchive({
        record,
        fullScore:
          combinedFullScore && combinedFullScore.partCount >= 2
            ? {
                filename: combinedFullScore.filename,
                musicxml: combinedFullScore.musicxml,
              }
            : null,
        systemStrips: stitchedStrips,
        lockedToOwner: lockPtraToOwner,
        ownerUser: currentUser,
      });

      setSyncedBannerText(
        `Exported ${exported.fileName} (${exported.fileCount} files: source PDF, project state, MusicXML, MIDI & text note previews${
          exported.lockedToOwner ? ' · AES-256-GCM Locked to Owner' : ''
        }).`
      );
      window.setTimeout(() => setSyncedBannerText(null), 4500);
    } catch (err: any) {
      setErrorMessage(err?.message || 'Could not export .ptra project archive.');
    } finally {
      setIsExportingPtra(false);
    }
  }, [
    analysisResult,
    currentFile,
    isExportingPtra,
    lockPtraToOwner,
    currentUser,
    handleGoogleSignIn,
    currentProjectId,
    homrResultsByKey,
    activeStage,
    primaryMusicPage,
    sortedIncludedPages,
    stage2PageNum,
    scoreConcertFifths,
    stitchAllPages,
    selectedStripPartId,
    renderedPage,
    pageDividers,
    customBarlinesByStripKey,
    projectCreatedAt,
    combinedFullScore,
    stitchedStrips,
  ]);

  const handleExportSavedProjectPtra = useCallback(
    async (projectId: string) => {
      if (exportingSavedPtraId) return;
      if (lockPtraToOwner && !currentUser) {
        setErrorMessage('Sign in with your Google Account to export an Owner-Locked .ptra file.');
        void handleGoogleSignIn();
        return;
      }
      setExportingSavedPtraId(projectId);
      setErrorMessage(null);
      try {
        const saved = await loadOrchestralProject(projectId);
        if (!saved) {
          setErrorMessage('Could not load saved project for .ptra export.');
          return;
        }
        const readyEntries: Array<{ part: PartXmlMetadata; musicxml: string }> = [];
        for (const part of saved.analysisResult.parts || []) {
          const entry = saved.homrResultsByKey?.[`part-${part.staveIndex}`];
          if (entry && entry.musicxml) {
            readyEntries.push({
              part: {
                staveIndex: part.staveIndex,
                name: part.name,
                shortName: part.shortName,
                section: part.section,
                clef: part.clef,
                transposition: part.transposition,
                percussionPreset: part.percussionPreset || inferPercussionPresetId(part),
                concertFifths: saved.scoreConcertFifths ?? 0,
                scoreTitle: saved.analysisResult.title,
                composer: saved.analysisResult.composer,
                timeSignature: saved.analysisResult.timeSignature,
              },
              musicxml: entry.rawMusicxml || entry.musicxml,
            });
          }
        }
        const mergedFull =
          readyEntries.length >= 2
            ? mergePartMusicXmlsToFullScore(readyEntries, {
                title: saved.analysisResult.title,
                composer: saved.analysisResult.composer,
                concertFifths: saved.scoreConcertFifths ?? 0,
                timeSignature: saved.analysisResult.timeSignature,
              })
            : null;

        const exported = await exportOrchestralPtraArchive({
          record: saved,
          fullScore:
            mergedFull && mergedFull.partCount >= 2
              ? {
                  filename: mergedFull.filename,
                  musicxml: mergedFull.musicxml,
                }
              : null,
          lockedToOwner: lockPtraToOwner,
          ownerUser: currentUser,
        });

        setSyncedBannerText(
          `Exported ${exported.fileName} (${exported.fileCount} archived files${
            exported.lockedToOwner ? ' · AES-256-GCM Locked to Owner' : ''
          }).`
        );
        window.setTimeout(() => setSyncedBannerText(null), 4500);
      } catch (err: any) {
        setErrorMessage(err?.message || 'Could not export saved project as .ptra.');
      } finally {
        setExportingSavedPtraId(null);
      }
    },
    [exportingSavedPtraId, lockPtraToOwner, currentUser, handleGoogleSignIn]
  );

  const handleImportPtraFile = useCallback(
    async (file: File | Blob) => {
      if (isImportingPtra) return;
      setIsImportingPtra(true);
      setErrorMessage(null);
      try {
        const imported = await importPtraArchive(file, currentUser);
        if (imported.mode === 'solo') {
          await saveSoloDraft(imported.draft);
          setSoloDraftReloadSignal((n) => n + 1);
          setAppMode('solo');
          return;
        }

        const record = imported.record;
        await saveOrchestralProject(record);
        await refreshSavedProjectsList();
        setLockPtraToOwner(Boolean(imported.lockedToOwner && currentUser));
        setAppMode('orchestral');
        await restoreOrchestralProjectRecord(record);

        setSyncedBannerText(
          `Opened "${record.title}" from .ptra archive (${
            Object.keys(record.homrResultsByKey || {}).length
          }/${record.partsCount} parts transcribed${
            imported.lockedToOwner
              ? ` · Owner Lock verified for ${imported.ownerEmailHint || currentUser?.email || 'your account'}`
              : ''
          }).`
        );
        window.setTimeout(() => setSyncedBannerText(null), 4500);
      } catch (err: any) {
        setErrorMessage(err?.message || 'Failed to open .ptra project archive.');
      } finally {
        setIsImportingPtra(false);
      }
    },
    [isImportingPtra, currentUser, refreshSavedProjectsList, restoreOrchestralProjectRecord]
  );

  // OS File Handling API (window.launchQueue): automatically opens a .ptra file when double-clicked in Finder / Windows Explorer
  useEffect(() => {
    if ((window as any).__deferredPwaPrompt) {
      setDeferredPwaPrompt((window as any).__deferredPwaPrompt);
    }

    const onBeforeInstall = (e: Event) => {
      e.preventDefault();
      (window as any).__deferredPwaPrompt = e;
      setDeferredPwaPrompt(e);
    };
    const onPromptReady = (e: Event) => {
      const detail = (e as CustomEvent)?.detail || (window as any).__deferredPwaPrompt;
      if (detail) setDeferredPwaPrompt(detail);
    };
    const onAppInstalled = () => {
      (window as any).__deferredPwaPrompt = null;
      setDeferredPwaPrompt(null);
    };
    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    window.addEventListener('partitura-pwa-prompt-ready', onPromptReady);
    window.addEventListener('appinstalled', onAppInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('partitura-pwa-prompt-ready', onPromptReady);
      window.removeEventListener('appinstalled', onAppInstalled);
    };
  }, []);

  useEffect(() => {
    const lq = (window as any).launchQueue;
    if (!lq || typeof lq.setConsumer !== 'function') return;
    lq.setConsumer(async (launchParams: { files?: Array<{ getFile: () => Promise<File> }> }) => {
      if (!launchParams?.files || launchParams.files.length === 0) return;
      try {
        const fileHandle = launchParams.files[0];
        const file = await fileHandle.getFile();
        if (file) {
          await handleImportPtraFile(file);
        }
      } catch (err: any) {
        setErrorMessage(err?.message || 'Could not open double-clicked .ptra file.');
      }
    });
  }, [handleImportPtraFile]);

  const handleInstallDesktopPwa = useCallback(async () => {
    const promptEvent = deferredPwaPrompt || (window as any).__deferredPwaPrompt;
    if (!promptEvent) {
      setShowPwaInstallGuide(true);
      return;
    }
    try {
      await promptEvent.prompt();
      const choice = await promptEvent.userChoice;
      if (choice?.outcome === 'accepted') {
        (window as any).__deferredPwaPrompt = null;
        setDeferredPwaPrompt(null);
        setShowPwaInstallGuide(false);
        setSyncedBannerText(
          'Partitura installed as a desktop app · double-clicking .ptra files in your OS will now open them directly in Partitura.'
        );
        window.setTimeout(() => setSyncedBannerText(null), 5000);
      }
    } catch {
      setShowPwaInstallGuide(true);
    }
  }, [deferredPwaPrompt]);

  const handleDeleteSavedProject = useCallback(
    async (projectId: string) => {
      try {
        await deleteOrchestralProject(projectId);
        if (currentProjectId === projectId) {
          setCurrentProjectId(null);
          setLastSavedAt(null);
        }
        await refreshSavedProjectsList();
      } catch {
        // ignore deletion error
      }
    },
    [currentProjectId, refreshSavedProjectsList]
  );

  const handleCloseScoreToStart = useCallback(() => {
    void handleSaveCurrentProject(true);
    setRenderedPage(null);
    setAnalysisResult(null);
    setPdfSession(null);
    setCurrentFile(null);
    currentFileBlobRef.current = null;
    setCurrentProjectId(null);
    setLastSavedAt(null);
    setStage2PageData(null);
    setStitchedStrips([]);
    setPageThumbnails({});
    setActiveStage('stage0_preprocess');
  }, [handleSaveCurrentProject]);

  // Clear cached strip overrides for a specific page whenever its vertical or horizontal dividers change
  const clearStaleOmrForPage = useCallback((pageNum: number) => {
    const prefix = `p${pageNum}-`;
    setCustomBarlinesByStripKey((prev) => {
      const next = { ...prev };
      for (const k of Object.keys(next)) {
        if (k.startsWith(prefix)) delete next[k];
      }
      return next;
    });
  }, []);

  // Process any uploaded PDF, image, or .ptra project archive file of any size
  const processScoreFile = async (file: File | Blob, fileName: string) => {
    if (fileName.toLowerCase().endsWith('.ptra')) {
      await handleImportPtraFile(file);
      return;
    }
    currentFileBlobRef.current = file;
    setCurrentProjectId(`proj-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    setProjectCreatedAt(Date.now());
    setLastSavedAt(null);
    setIsAnalyzing(true);
    setErrorMessage(null);
    setAnalysisResult(null);
    setSelectedPartIndex(null);
    setPageDividers({});
    setStitchedStrips([]);
    setPageThumbnails({});
    setCustomBarlinesByStripKey({});
    cancelAllPartsRef.current = true;
    setIsTranscribingAllParts(false);
    setTranscribeAllProgress(null);
    setHomrResultsByKey({});
    setHomrErrorsByKey({});
    setExpandedXmlKeys({});
    setActiveStage('stage0_preprocess');
    setCurrentFile({ name: fileName, size: file.size });

    try {
      const isPdf = file.type === 'application/pdf' || fileName.toLowerCase().endsWith('.pdf');
      let payload: FirstInstrumentPagePayload;

      if (isPdf) {
        payload = await extractFirstInstrumentPageFromPdf(file, (status, pct) => {
          setProgressStatus(status);
          setProgressPct(pct);
        });
      } else {
        setProgressStatus('Reading score image and cropping left half (50% width)...');
        setProgressPct(35);

        const imageDataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as string);
          reader.onerror = reject;
          reader.readAsDataURL(file);
        });

        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = reject;
          el.src = imageDataUrl;
        });

        const canvas = document.createElement('canvas');
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0);
        }

        const detectedStaveBands = detectStavesFromCanvas(canvas);
        const verticalInfo = detectVerticalBarlinesFromCanvas(canvas, detectedStaveBands);
        const aiScanImage = createLeftHalfAiCropFromCanvas(canvas, detectedStaveBands);
        const singlePageData: RenderedPageData = {
          pageNumber: 1,
          width: img.width,
          height: img.height,
          fullPageImage: imageDataUrl,
          leftMarginLines: [],
          detectedStaveBands,
          detectedVerticalDividers: verticalInfo.verticalDividers,
          detectedSystemLeftX: verticalInfo.systemLeftX,
          detectedStaveHeaders: verticalInfo.staveHeaders,
          detectedHasTimeSignature: verticalInfo.hasEnsembleTimeSignature,
        };
        const session = new ScorePdfSession(null, 1, singlePageData);

        payload = {
          pageNumber: 1,
          pageCount: 1,
          width: img.width,
          height: img.height,
          fullPageImage: imageDataUrl,
          aiScanImage,
          leftMarginLines: [],
          detectedStaveBands,
          detectedVerticalDividers: verticalInfo.verticalDividers,
          detectedSystemLeftX: verticalInfo.systemLeftX,
          detectedStaveHeaders: verticalInfo.staveHeaders,
          detectedHasTimeSignature: verticalInfo.hasEnsembleTimeSignature,
          pdfMeta: {},
          session,
        };
      }

      const initialIncluded: number[] = [];
      for (let p = payload.pageNumber; p <= payload.pageCount; p++) {
        initialIncluded.push(p);
      }

      setRenderedPage(payload);
      setPdfSession(payload.session);
      setPrimaryMusicPage(payload.pageNumber);
      setIncludedPages(initialIncluded.length > 0 ? initialIncluded : [1]);
      setFocusedPreprocessPage(payload.pageNumber);
      setRangeStartInput(String(payload.pageNumber));
      setRangeEndInput(String(payload.pageCount));
      setStage2PageNum(payload.pageNumber);
      setStage2PageData({
        pageNumber: payload.pageNumber,
        width: payload.width,
        height: payload.height,
        fullPageImage: payload.fullPageImage,
        leftMarginLines: payload.leftMarginLines,
        detectedStaveBands: payload.detectedStaveBands,
        detectedVerticalDividers: payload.detectedVerticalDividers,
        detectedSystemLeftX: payload.detectedSystemLeftX,
        detectedStaveHeaders: payload.detectedStaveHeaders,
        detectedHasTimeSignature: payload.detectedHasTimeSignature,
      });

      setProgressStatus(
        `AI model scanning left half of Page ${payload.pageNumber} (of ${payload.pageCount})...`
      );
      setProgressPct(80);

      const response = await fetch('/api/identify-parts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          aiScanImage: payload.aiScanImage,
          isLeftHalfCrop: true,
          leftMarginLines: payload.leftMarginLines,
          detectedStaveBands: payload.detectedStaveBands,
          pdfMeta: payload.pdfMeta,
          fileName,
          pageNumber: payload.pageNumber,
          pageCount: payload.pageCount,
        }),
      });

      const data: ScoreAnalysisResult = await response.json();
      if (!response.ok) {
        throw new Error((data as any).message || 'Could not identify parts on this score.');
      }

      const normalizedParts = data.parts.map((p) => {
        const transInfo = getInstrumentTranspositionInfo(p);
        return {
          ...p,
          transposition: transInfo.canonicalLabel,
          percussionPreset: transInfo.isUnpitched ? inferPercussionPresetId(p) : undefined,
        };
      });
      const normalizedData: ScoreAnalysisResult = {
        ...data,
        parts: normalizedParts,
      };

      setAnalysisResult(normalizedData);
      if (normalizedData.parts.length > 0) {
        setSelectedStripPartId(normalizedData.parts[0].staveIndex);
      }

      // Initialize Stage 2 2D Grid dividers (horizontal staves + vertical barlines) for the primary music page
      const initialLayout = computeAutoDividersFromStaves(
        payload.pageNumber,
        payload.pageNumber,
        payload.detectedStaveBands,
        payload.leftMarginLines,
        normalizedData.parts,
        payload.detectedVerticalDividers,
        payload.detectedSystemLeftX
      );
      const initialConcertFifths = parseConcertKeyToFifths(normalizedData.keySignature) ?? 0;
      setScoreConcertFifths(initialConcertFifths);

      const initialPartsMap = new Map<number, IdentifiedPart>();
      for (const p of normalizedData.parts) {
        initialPartsMap.set(p.staveIndex, p);
      }

      const initialDerivedHeaders = deriveStaveHeadersFromConcertKey({
        concertFifths: initialConcertFifths,
        slicePartIds: initialLayout.slicePartIds,
        partsById: initialPartsMap,
        dividers: initialLayout.dividers,
        systemLeftX: initialLayout.systemLeftX,
        m1StartX: initialLayout.verticalDividers[0] ?? initialLayout.systemLeftX + 55,
        hasEnsembleTimeSignature: payload.detectedHasTimeSignature ?? false,
      });

      setPageDividers({
        [payload.pageNumber]: {
          pageNumber: payload.pageNumber,
          dividers: initialLayout.dividers,
          slicePartIds: initialLayout.slicePartIds,
          verticalDividers: initialLayout.verticalDividers,
          systemLeftX: initialLayout.systemLeftX,
          staveHeaders: initialDerivedHeaders,
          hasEnsembleTimeSignature: payload.detectedHasTimeSignature ?? false,
          concertFifths: initialConcertFifths,
          concertKeySource: data.keySignature ? `Step 1 (${data.keySignature})` : 'Default Concert Key',
        },
      });

      setProgressPct(100);
    } catch (err: any) {
      console.error('File processing error:', err);
      setErrorMessage(err.message || 'Failed to open or analyze score file.');
    } finally {
      setIsAnalyzing(false);
      setProgressStatus('');
    }
  };

  // Allow user in Pre-process to choose any page as the Instrument Identification page and re-scan
  const handleReidentifyPartsOnPage = useCallback(
    async (targetPageNum: number) => {
      if (!pdfSession || !currentFile || isReidentifyingPage || isAnalyzing) return;
      const validPage = Math.max(1, Math.min(pdfSession.pageCount, targetPageNum));
      setIsReidentifyingPage(true);
      setErrorMessage(null);

      try {
        // Ensure targetPageNum is included in the selected pages
        setIncludedPages((prev) =>
          prev.includes(validPage) ? prev : [...prev, validPage].sort((a, b) => a - b)
        );
        const pageData = await pdfSession.getRenderedPage(validPage);
        const aiScanImage = await createLeftHalfAiCropFromImageDataUrl(
          pageData.fullPageImage,
          pageData.detectedStaveBands
        );

        const nextPayload: FirstInstrumentPagePayload = {
          pageNumber: validPage,
          pageCount: pdfSession.pageCount,
          width: pageData.width,
          height: pageData.height,
          fullPageImage: pageData.fullPageImage,
          aiScanImage,
          leftMarginLines: pageData.leftMarginLines,
          detectedStaveBands: pageData.detectedStaveBands,
          detectedVerticalDividers: pageData.detectedVerticalDividers || [],
          detectedSystemLeftX: pageData.detectedSystemLeftX ?? 60,
          detectedStaveHeaders: pageData.detectedStaveHeaders,
          detectedHasTimeSignature: pageData.detectedHasTimeSignature,
          pdfMeta: renderedPage?.pdfMeta || {},
          session: pdfSession,
        };

        const response = await fetch('/api/identify-parts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            aiScanImage,
            isLeftHalfCrop: true,
            leftMarginLines: pageData.leftMarginLines,
            detectedStaveBands: pageData.detectedStaveBands,
            pdfMeta: nextPayload.pdfMeta,
            fileName: currentFile.name,
            pageNumber: validPage,
            pageCount: pdfSession.pageCount,
          }),
        });

        const data: ScoreAnalysisResult = await response.json();
        if (!response.ok) {
          throw new Error((data as any).message || `Could not identify parts on Page ${validPage}.`);
        }

        const normalizedParts = data.parts.map((p) => {
          const transInfo = getInstrumentTranspositionInfo(p);
          return {
            ...p,
            transposition: transInfo.canonicalLabel,
            percussionPreset: transInfo.isUnpitched ? inferPercussionPresetId(p) : undefined,
          };
        });
        const normalizedData: ScoreAnalysisResult = {
          ...data,
          parts: normalizedParts,
        };

        setRenderedPage(nextPayload);
        setPrimaryMusicPage(validPage);
        setStage2PageNum(validPage);
        setStage2PageData(pageData);
        setAnalysisResult(normalizedData);
        if (normalizedData.parts.length > 0) {
          setSelectedStripPartId(normalizedData.parts[0].staveIndex);
        }

        const initialLayout = computeAutoDividersFromStaves(
          validPage,
          validPage,
          pageData.detectedStaveBands,
          pageData.leftMarginLines,
          normalizedData.parts,
          pageData.detectedVerticalDividers,
          pageData.detectedSystemLeftX
        );
        const initialConcertFifths = parseConcertKeyToFifths(normalizedData.keySignature) ?? 0;
        setScoreConcertFifths(initialConcertFifths);

        const initialPartsMap = new Map<number, IdentifiedPart>();
        for (const p of normalizedData.parts) {
          initialPartsMap.set(p.staveIndex, p);
        }

        const initialDerivedHeaders = deriveStaveHeadersFromConcertKey({
          concertFifths: initialConcertFifths,
          slicePartIds: initialLayout.slicePartIds,
          partsById: initialPartsMap,
          dividers: initialLayout.dividers,
          systemLeftX: initialLayout.systemLeftX,
          m1StartX: initialLayout.verticalDividers[0] ?? initialLayout.systemLeftX + 55,
          hasEnsembleTimeSignature: pageData.detectedHasTimeSignature ?? false,
        });

        setPageDividers((prev) => ({
          ...prev,
          [validPage]: {
            pageNumber: validPage,
            dividers: initialLayout.dividers,
            slicePartIds: initialLayout.slicePartIds,
            verticalDividers: initialLayout.verticalDividers,
            systemLeftX: initialLayout.systemLeftX,
            staveHeaders: initialDerivedHeaders,
            hasEnsembleTimeSignature: pageData.detectedHasTimeSignature ?? false,
            concertFifths: initialConcertFifths,
            concertKeySource: data.keySignature ? `Page ${validPage} (${data.keySignature})` : 'Default Concert Key',
          },
        }));

        setSyncedBannerText(
          `Identified ${normalizedData.parts.length} instrument staves from Page ${validPage}.`
        );
        window.setTimeout(() => setSyncedBannerText(null), 3500);
      } catch (err: any) {
        setErrorMessage(err?.message || `Failed to identify instruments on Page ${validPage}.`);
      } finally {
        setIsReidentifyingPage(false);
      }
    },
    [pdfSession, currentFile, isReidentifyingPage, isAnalyzing, renderedPage?.pdfMeta]
  );

  // Load any page in Stage 2/3 and auto-detect its 2D Grid dividers (horizontal staves + vertical barlines) if not yet initialized
  const loadStage2Page = useCallback(
    async (targetPage: number, forceRecalculate: boolean = false) => {
      if (!pdfSession || !analysisResult) return;
      const validPage = Math.max(1, Math.min(pdfSession.pageCount, targetPage));
      setStage2PageNum(validPage);
      setIsLoadingStage2Page(true);

      try {
        const pageData = await pdfSession.getRenderedPage(validPage);
        setStage2PageData(pageData);

        setPageDividers((prev) => {
          if (!forceRecalculate && prev[validPage]) {
            return prev;
          }
          const computed = computeAutoDividersFromStaves(
            validPage,
            primaryMusicPage,
            pageData.detectedStaveBands,
            pageData.leftMarginLines,
            analysisResult.parts,
            pageData.detectedVerticalDividers,
            pageData.detectedSystemLeftX
          );
          return {
            ...prev,
            [validPage]: {
              pageNumber: validPage,
              dividers: computed.dividers,
              slicePartIds: computed.slicePartIds,
              verticalDividers: computed.verticalDividers,
              systemLeftX: computed.systemLeftX,
              staveHeaders: pageData.detectedStaveHeaders ?? [],
              hasEnsembleTimeSignature: pageData.detectedHasTimeSignature ?? false,
            },
          };
        });

        // Silently warm the next page in the background so Stage 2 page flips feel instant
        const currIncludedIdx = sortedIncludedPages.indexOf(validPage);
        const nextIncludedPage =
          currIncludedIdx >= 0 && currIncludedIdx < sortedIncludedPages.length - 1
            ? sortedIncludedPages[currIncludedIdx + 1]
            : validPage < pdfSession.pageCount
            ? validPage + 1
            : null;
        if (nextIncludedPage !== null) {
          window.setTimeout(() => {
            pdfSession.prefetchPage(nextIncludedPage);
          }, 120);
        }
      } catch (err: any) {
        console.error('Failed loading Stage 2 page:', err);
      } finally {
        setIsLoadingStage2Page(false);
      }
    },
    [pdfSession, analysisResult, primaryMusicPage, sortedIncludedPages]
  );

  // Ensure active Stage 2/3 page stays within the user's selected Pre-process pages
  useEffect(() => {
    if (!pdfSession || !analysisResult || sortedIncludedPages.length === 0) return;
    if (!sortedIncludedPages.includes(stage2PageNum)) {
      const nextValidPage = sortedIncludedPages[0];
      setStage2PageNum(nextValidPage);
      if (
        activeStage === 'stage2_horizontal' ||
        activeStage === 'stage2_vertical' ||
        activeStage === 'stage3_strips' ||
        activeStage === 'stage5_homr'
      ) {
        void loadStage2Page(nextValidPage);
      }
    }
  }, [sortedIncludedPages, stage2PageNum, pdfSession, analysisResult, activeStage, loadStage2Page]);

  // Re-run pixel-level stave gap AND multi-stave vertical barline detection for the current page
  const handleAutoDetectGapsOnCurrentPage = async (targetPageOverride?: number) => {
    if (!pdfSession || !analysisResult || isAutoDetectingGaps) return;
    const targetPage = targetPageOverride ?? stage2PageNum;
    setIsAutoDetectingGaps(true);

    try {
      await new Promise((r) => setTimeout(r, 40));
      const pageData = await pdfSession.getRenderedPage(targetPage);
      const detected = await reDetectPageGapsFromImage(
        pageData,
        primaryMusicPage,
        analysisResult.parts
      );

      const updatedPageData: RenderedPageData = {
        ...pageData,
        detectedStaveBands: detected.detectedStaveBands,
        detectedVerticalDividers: detected.verticalDividers,
        detectedSystemLeftX: detected.systemLeftX,
        detectedStaveHeaders: detected.staveHeaders,
        detectedHasTimeSignature: detected.hasEnsembleTimeSignature,
      };
      pdfSession.pageCache.set(targetPage, updatedPageData);
      if (targetPage === stage2PageNum) {
        setStage2PageData(updatedPageData);
      }

      setPageDividers((prev) => ({
        ...prev,
        [targetPage]: {
          pageNumber: targetPage,
          dividers: detected.dividers,
          slicePartIds: detected.slicePartIds,
          verticalDividers: detected.verticalDividers,
          systemLeftX: detected.systemLeftX,
          staveHeaders: detected.staveHeaders,
          hasEnsembleTimeSignature: detected.hasEnsembleTimeSignature,
        },
      }));
      clearStaleOmrForPage(targetPage);

      setSyncedBannerText(
        `Auto-detected ${detected.dividers.length - 1} staves × ${Math.max(
          0,
          detected.verticalDividers.length - 1
        )} measures grid on Page ${targetPage} (M.1 Start placed after Clef/Key at X:${
          detected.verticalDividers[0] ?? 148
        })`
      );
      setTimeout(() => setSyncedBannerText(null), 3200);
    } catch (err: any) {
      console.error('Failed auto-detecting grid on page:', err);
      setErrorMessage(err.message || `Could not auto-detect stave & barline grid on Page ${targetPage}.`);
    } finally {
      setIsAutoDetectingGaps(false);
    }
  };

  // Update ONLY the Concert Pitch key signature on the current page (and default for future pages),
  // immediately transposing every transposing instrument's written key via the Circle of Fifths with zero AI calls.
  const handleChangeConcertKeyOnCurrentPage = (nextConcertFifths: number) => {
    const clamped = Math.max(-7, Math.min(7, Math.round(nextConcertFifths)));
    setScoreConcertFifths(clamped);
    const targetPage = stage2PageNum;
    setPageDividers((prev) => {
      const curr = prev[targetPage];
      if (!curr) return prev;
      const derived = deriveStaveHeadersFromConcertKey({
        concertFifths: clamped,
        slicePartIds: curr.slicePartIds,
        partsById,
        dividers: curr.dividers,
        systemLeftX: curr.systemLeftX,
        m1StartX: curr.verticalDividers[0] ?? curr.systemLeftX + 55,
        hasEnsembleTimeSignature: Boolean(curr.hasEnsembleTimeSignature),
      });
      return {
        ...prev,
        [targetPage]: {
          ...curr,
          concertFifths: clamped,
          concertKeySource: 'Concert Pitch (Manual)',
          staveHeaders: derived,
        },
      };
    });
  };

  // Run a single lightweight Gemini Vision call on Measure 1 to:
  // (1) snap Divider #0 (M.1 Start) cleanly past the widest Clef + Key (+ Time) header, and
  // (2) read ONE Concert Pitch key signature and derive all transposing instruments' written keys.
  const handleSnapClefKeyHeaderOnCurrentPage = async () => {
    if (!pdfSession || isSnappingClefKey) return;
    const targetPage = stage2PageNum;
    const layout = pageDividers[targetPage];
    if (!layout || layout.verticalDividers.length < 2) return;

    setIsSnappingClefKey(true);
    setErrorMessage(null);
    try {
      const pageData = await pdfSession.getRenderedPage(targetPage);
      const firstInteriorBarX = layout.verticalDividers[1];
      const { cropImage, cropRightX } = await createMeasureOneHeaderAiCrop(
        pageData.fullPageImage,
        layout.dividers,
        layout.systemLeftX,
        firstInteriorBarX
      );

      const concertStaveHints = findConcertPitchStaveHints(layout.slicePartIds, partsById);

      const resp = await fetch('/api/detect-clef-key-header', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          headerCropImage: cropImage,
          cropRightX,
          systemLeftX: layout.systemLeftX,
          firstInteriorBarX,
          staveCount: Math.max(1, layout.dividers.length - 1),
          concertStaveHints,
          pageNumber: targetPage,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        throw new Error(data?.message || `AI Clef/Key scan failed (HTTP ${resp.status}).`);
      }

      const minAllowed = Math.max(20, (layout.systemLeftX || 75) + 10);
      const maxAllowed = Math.max(minAllowed + 4, firstInteriorBarX - 14);
      const snappedX = Math.max(
        minAllowed,
        Math.min(maxAllowed, Math.round(Number(data.m1StartX) || layout.verticalDividers[0]))
      );
      const aiConcertFifths = Math.max(
        -7,
        Math.min(7, Math.round(Number(data.concertFifths) || 0))
      );
      const hasTimeSig = Boolean(data.hasEnsembleTimeSignature);
      const aiWidestStave = Number(data.widestStaveIndex) || null;
      const aiRefStave = Number(data.referenceStaveIndex) || 1;

      setScoreConcertFifths(aiConcertFifths);

      const derivedHeaders = deriveStaveHeadersFromConcertKey({
        concertFifths: aiConcertFifths,
        slicePartIds: layout.slicePartIds,
        partsById,
        dividers: layout.dividers,
        systemLeftX: layout.systemLeftX,
        m1StartX: snappedX,
        hasEnsembleTimeSignature: hasTimeSig,
        widestStaveIndexOverride: aiWidestStave,
      });

      const nextVert = [...layout.verticalDividers];
      nextVert[0] = snappedX;

      const updatedPageData: RenderedPageData = {
        ...pageData,
        detectedVerticalDividers: nextVert,
        detectedStaveHeaders: derivedHeaders,
        detectedHasTimeSignature: hasTimeSig,
      };
      pdfSession.pageCache.set(targetPage, updatedPageData);
      if (targetPage === stage2PageNum) {
        setStage2PageData(updatedPageData);
      }

      const refPartId = layout.slicePartIds[Math.max(0, aiRefStave - 1)] ?? aiRefStave;
      const refPartName = partsById.get(refPartId)?.shortName || `Stave #${aiRefStave}`;

      setPageDividers((prev) => {
        const curr = prev[targetPage];
        if (!curr) return prev;
        const updatedVert = [...curr.verticalDividers];
        updatedVert[0] = snappedX;
        return {
          ...prev,
          [targetPage]: {
            ...curr,
            verticalDividers: updatedVert,
            staveHeaders: derivedHeaders,
            hasEnsembleTimeSignature: hasTimeSig,
            concertFifths: aiConcertFifths,
            concertKeySource: `AI · #${aiRefStave} (${refPartName})`,
          },
        };
      });
      clearStaleOmrForPage(targetPage);

      setSyncedBannerText(
        `AI snapped M.1 Start to X:${snappedX} · Concert ${formatFifthsLabel(aiConcertFifths)} (read #${aiRefStave} ${refPartName}, transposed ${derivedHeaders.length} staves)`
      );
      setTimeout(() => setSyncedBannerText(null), 3800);
    } catch (err: any) {
      console.error('Failed AI Clef/Key header detection:', err);
      setErrorMessage(
        err.message || `Could not run AI Clef & Key header scan on Page ${targetPage}.`
      );
    } finally {
      setIsSnappingClefKey(false);
    }
  };

  // Sync the current page's 2D Grid (horizontal stave dividers + vertical barlines) to all selected pages of the score
  const syncCurrentDividersToAllPages = () => {
    if (!pdfSession || !pageDividers[stage2PageNum]) return;
    const source = pageDividers[stage2PageNum];
    const targetPages = sortedIncludedPages.length > 0 ? sortedIncludedPages : [stage2PageNum];
    setPageDividers((prev) => {
      const nextMap: Record<number, PageDividerLayout> = { ...prev };
      for (const p of targetPages) {
        nextMap[p] = {
          pageNumber: p,
          dividers: [...source.dividers],
          slicePartIds: [...source.slicePartIds],
          verticalDividers: [...source.verticalDividers],
          systemLeftX: source.systemLeftX,
          staveHeaders: p === stage2PageNum ? source.staveHeaders : prev[p]?.staveHeaders,
          hasEnsembleTimeSignature:
            p === stage2PageNum
              ? source.hasEnsembleTimeSignature
              : prev[p]?.hasEnsembleTimeSignature,
        };
        clearStaleOmrForPage(p);
      }
      return nextMap;
    });
    setSyncedBannerText(
      `Synced ${source.dividers.length - 1} Staves × ${Math.max(
        0,
        source.verticalDividers.length - 1
      )} Measures grid across ${targetPages.length} selected pages (${compressPageRanges(targetPages)})`
    );
    setTimeout(() => setSyncedBannerText(null), 2800);
  };

  // Pointer drag handling for moving Horizontal Stave Dividers (Y) AND Vertical Barline Dividers (X) on the score page canvas
  useEffect(() => {
    if (draggingDividerIdx === null && draggingVerticalDividerIdx === null) return;

    const handlePointerMove = (e: PointerEvent) => {
      if (!stage2CanvasRef.current) return;
      const rect = stage2CanvasRef.current.getBoundingClientRect();
      if (rect.height <= 0 || rect.width <= 0) return;

      if (draggingDividerIdx !== null) {
        const relY = ((e.clientY - rect.top) / rect.height) * 1000;
        const clampedRawY = Math.max(5, Math.min(995, Math.round(relY)));

        setPageDividers((prev) => {
          const layout = prev[stage2PageNum];
          if (!layout) return prev;
          const nextDividers = [...layout.dividers];
          const minAllowed = draggingDividerIdx > 0 ? nextDividers[draggingDividerIdx - 1] + 6 : 5;
          const maxAllowed =
            draggingDividerIdx < nextDividers.length - 1
              ? nextDividers[draggingDividerIdx + 1] - 6
              : 995;
          nextDividers[draggingDividerIdx] = Math.max(minAllowed, Math.min(maxAllowed, clampedRawY));
          return {
            ...prev,
            [stage2PageNum]: {
              ...layout,
              dividers: nextDividers,
            },
          };
        });
      }

      if (draggingVerticalDividerIdx !== null) {
        const relX = ((e.clientX - rect.left) / rect.width) * 1000;
        const clampedRawX = Math.max(15, Math.min(994, Math.round(relX)));

        setPageDividers((prev) => {
          const layout = prev[stage2PageNum];
          if (!layout) return prev;
          const nextVert = [...layout.verticalDividers];
          const minAllowed =
            draggingVerticalDividerIdx > 0
              ? nextVert[draggingVerticalDividerIdx - 1] + 15
              : Math.max(20, (layout.systemLeftX || 75) + 8);
          const maxAllowed =
            draggingVerticalDividerIdx < nextVert.length - 1
              ? nextVert[draggingVerticalDividerIdx + 1] - 15
              : 994;
          nextVert[draggingVerticalDividerIdx] = Math.max(
            minAllowed,
            Math.min(maxAllowed, clampedRawX)
          );
          return {
            ...prev,
            [stage2PageNum]: {
              ...layout,
              verticalDividers: nextVert,
            },
          };
        });
        clearStaleOmrForPage(stage2PageNum);
      }
    };

    const handlePointerUp = () => {
      setDraggingDividerIdx(null);
      setDraggingVerticalDividerIdx(null);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
    };
  }, [draggingDividerIdx, draggingVerticalDividerIdx, stage2PageNum, clearStaleOmrForPage]);

  // Add a horizontal divider splitting slice `sliceIndex` at its vertical midpoint
  const splitSliceAtMidpoint = (sliceIndex: number, targetPage: number = stage2PageNum) => {
    setPageDividers((prev) => {
      const layout = prev[targetPage];
      if (!layout || sliceIndex < 0 || sliceIndex >= layout.dividers.length - 1) return prev;
      const topY = layout.dividers[sliceIndex];
      const botY = layout.dividers[sliceIndex + 1];
      if (botY - topY < 12) return prev;

      const midY = Math.round((topY + botY) / 2);
      const nextDividers = [
        ...layout.dividers.slice(0, sliceIndex + 1),
        midY,
        ...layout.dividers.slice(sliceIndex + 1),
      ];
      const assignedPart = layout.slicePartIds[sliceIndex] || 1;
      const nextPartIds = [
        ...layout.slicePartIds.slice(0, sliceIndex + 1),
        assignedPart,
        ...layout.slicePartIds.slice(sliceIndex + 1),
      ];

      return {
        ...prev,
        [targetPage]: {
          ...layout,
          dividers: nextDividers,
          slicePartIds: nextPartIds,
        },
      };
    });
  };

  // Add a new horizontal divider at the largest slice gap
  const addNewDividerLine = () => {
    const layout = pageDividers[stage2PageNum];
    if (!layout || layout.dividers.length < 2) return;
    let largestIdx = 0;
    let largestHeight = -1;
    for (let i = 0; i < layout.dividers.length - 1; i++) {
      const h = layout.dividers[i + 1] - layout.dividers[i];
      if (h > largestHeight) {
        largestHeight = h;
        largestIdx = i;
      }
    }
    splitSliceAtMidpoint(largestIdx, stage2PageNum);
  };

  // Delete horizontal divider `dividerIdx`
  const deleteDividerLine = (dividerIdx: number, targetPage: number = stage2PageNum) => {
    setPageDividers((prev) => {
      const layout = prev[targetPage];
      if (!layout || layout.dividers.length <= 2) return prev;
      const nextDividers = layout.dividers.filter((_, idx) => idx !== dividerIdx);
      const removeSliceIdx = Math.min(dividerIdx, layout.slicePartIds.length - 1);
      const nextPartIds = layout.slicePartIds.filter((_, idx) => idx !== removeSliceIdx);
      return {
        ...prev,
        [targetPage]: {
          ...layout,
          dividers: nextDividers,
          slicePartIds: nextPartIds,
        },
      };
    });
  };

  // Nudge a specific horizontal divider Y coordinate (used in Stage 3 inline strip controls)
  const nudgeHorizontalDividerOnPage = (
    pageNumber: number,
    dividerIdx: number,
    deltaY: number
  ) => {
    setPageDividers((prev) => {
      const layout = prev[pageNumber];
      if (!layout || dividerIdx < 0 || dividerIdx >= layout.dividers.length) return prev;
      const nextDividers = [...layout.dividers];
      const minAllowed = dividerIdx > 0 ? nextDividers[dividerIdx - 1] + 6 : 5;
      const maxAllowed =
        dividerIdx < nextDividers.length - 1 ? nextDividers[dividerIdx + 1] - 6 : 995;
      nextDividers[dividerIdx] = Math.max(
        minAllowed,
        Math.min(maxAllowed, nextDividers[dividerIdx] + deltaY)
      );
      return {
        ...prev,
        [pageNumber]: {
          ...layout,
          dividers: nextDividers,
        },
      };
    });
    clearStaleOmrForPage(pageNumber);
  };

  // Split a vertical measure column `measureColIdx` (0-based) at its horizontal midpoint across all staves
  const splitMeasureColumnAtMidpoint = (
    measureColIdx: number,
    targetPage: number = stage2PageNum
  ) => {
    setPageDividers((prev) => {
      const layout = prev[targetPage];
      if (
        !layout ||
        measureColIdx < 0 ||
        measureColIdx >= layout.verticalDividers.length - 1
      ) {
        return prev;
      }
      const leftX = layout.verticalDividers[measureColIdx];
      const rightX = layout.verticalDividers[measureColIdx + 1];
      if (rightX - leftX < 28) return prev;

      const midX = Math.round((leftX + rightX) / 2);
      const nextVert = [
        ...layout.verticalDividers.slice(0, measureColIdx + 1),
        midX,
        ...layout.verticalDividers.slice(measureColIdx + 1),
      ];
      return {
        ...prev,
        [targetPage]: {
          ...layout,
          verticalDividers: nextVert,
        },
      };
    });
    clearStaleOmrForPage(targetPage);
  };

  // Add a new vertical barline divider on `targetPage` (either at `explicitXNorm` or splitting the widest measure column)
  const addNewVerticalBarlineOnPage = (
    targetPage: number = stage2PageNum,
    explicitXNorm?: number
  ) => {
    const layout = pageDividers[targetPage];
    if (!layout || layout.verticalDividers.length < 2) return;
    if (typeof explicitXNorm === 'number') {
      const clampedX = Math.max(20, Math.min(994, Math.round(explicitXNorm)));
      if (layout.verticalDividers.some((x) => Math.abs(x - clampedX) < 14)) return;
      const nextVert = [...layout.verticalDividers, clampedX].sort((a, b) => a - b);
      setPageDividers((prev) => ({
        ...prev,
        [targetPage]: {
          ...layout,
          verticalDividers: nextVert,
        },
      }));
      clearStaleOmrForPage(targetPage);
      return;
    }

    let widestIdx = 0;
    let widestSpan = -1;
    for (let i = 0; i < layout.verticalDividers.length - 1; i++) {
      const span = layout.verticalDividers[i + 1] - layout.verticalDividers[i];
      if (span > widestSpan) {
        widestSpan = span;
        widestIdx = i;
      }
    }
    splitMeasureColumnAtMidpoint(widestIdx, targetPage);
  };

  // Delete a vertical barline divider `vIdx` on `targetPage`
  const deleteVerticalBarlineOnPage = (targetPage: number, vIdx: number) => {
    setPageDividers((prev) => {
      const layout = prev[targetPage];
      if (!layout || layout.verticalDividers.length <= 2) return prev;
      const nextVert = layout.verticalDividers.filter((_, idx) => idx !== vIdx);
      return {
        ...prev,
        [targetPage]: {
          ...layout,
          verticalDividers: nextVert,
        },
      };
    });
    clearStaleOmrForPage(targetPage);
  };

  // Nudge a vertical barline divider X coordinate on `targetPage` (e.g. M.1 Start after Clef)
  const nudgeVerticalBarlineOnPage = (
    pageNumber: number,
    vIdx: number,
    deltaX: number
  ) => {
    setPageDividers((prev) => {
      const layout = prev[pageNumber];
      if (!layout || vIdx < 0 || vIdx >= layout.verticalDividers.length) return prev;
      const nextVert = [...layout.verticalDividers];
      const minAllowed =
        vIdx > 0 ? nextVert[vIdx - 1] + 15 : Math.max(20, (layout.systemLeftX || 75) + 8);
      const maxAllowed =
        vIdx < nextVert.length - 1 ? nextVert[vIdx + 1] - 15 : 994;
      nextVert[vIdx] = Math.max(minAllowed, Math.min(maxAllowed, nextVert[vIdx] + deltaX));
      return {
        ...prev,
        [pageNumber]: {
          ...layout,
          verticalDividers: nextVert,
        },
      };
    });
    clearStaleOmrForPage(pageNumber);
  };

  // Change which identified instrument part is assigned to a specific horizontal slice
  const updateSlicePartAssignment = (sliceIndex: number, newPartId: number) => {
    setPageDividers((prev) => {
      const layout = prev[stage2PageNum];
      if (!layout) return prev;
      const nextPartIds = [...layout.slicePartIds];
      nextPartIds[sliceIndex] = newPartId;
      return {
        ...prev,
        [stage2PageNum]: {
          ...layout,
          slicePartIds: nextPartIds,
        },
      };
    });
  };

  // Build stitched single-instrument horizontal strips across pages when entering Step 4 or Step 5
  useEffect(() => {
    if (
      (activeStage !== 'stage3_strips' && activeStage !== 'stage5_homr') ||
      !pdfSession ||
      !analysisResult
    ) {
      return;
    }

    let cancelled = false;
    const generateStrips = async () => {
      setIsBuildingStrips(true);
      const targetPart =
        analysisResult.parts.find((p) => p.staveIndex === selectedStripPartId) ||
        analysisResult.parts[0];
      if (!targetPart) {
        setIsBuildingStrips(false);
        return;
      }

      const pagesToExtract: number[] = stitchAllPages ? [...sortedIncludedPages] : [stage2PageNum];

      const collected: StitchedInstrumentStrip[] = [];
      const newlyInitializedLayouts: Record<number, PageDividerLayout> = {};

      for (const pNum of pagesToExtract) {
        if (cancelled) return;
        try {
          const pageData = await pdfSession.getRenderedPage(pNum);
          let layout = pageDividers[pNum];
          if (!layout) {
            const auto = computeAutoDividersFromStaves(
              pNum,
              primaryMusicPage,
              pageData.detectedStaveBands,
              pageData.leftMarginLines,
              analysisResult.parts,
              pageData.detectedVerticalDividers,
              pageData.detectedSystemLeftX
            );
            layout = {
              pageNumber: pNum,
              dividers: auto.dividers,
              slicePartIds: auto.slicePartIds,
              verticalDividers: auto.verticalDividers,
              systemLeftX: auto.systemLeftX,
              staveHeaders: pageData.detectedStaveHeaders ?? [],
              hasEnsembleTimeSignature: pageData.detectedHasTimeSignature ?? false,
            };
            newlyInitializedLayouts[pNum] = layout;
          }

          // Find all slices on page `pNum` assigned to `targetPart.staveIndex`
          for (let sIdx = 0; sIdx < layout.dividers.length - 1; sIdx++) {
            if (layout.slicePartIds[sIdx] === targetPart.staveIndex) {
              const ymin = layout.dividers[sIdx];
              const ymax = layout.dividers[sIdx + 1];
              const croppedUrl = await cropHorizontalStaveStrip(
                pageData.fullPageImage,
                ymin,
                ymax
              );
              collected.push({
                pageNumber: pNum,
                sliceIndex: sIdx,
                staveIndex: targetPart.staveIndex,
                partName: targetPart.name,
                shortName: targetPart.shortName,
                ymin,
                ymax,
                imageDataUrl: croppedUrl,
              });
            }
          }
        } catch (e) {
          console.warn(`Could not extract strip on page ${pNum}:`, e);
        }
      }

      if (!cancelled) {
        if (Object.keys(newlyInitializedLayouts).length > 0) {
          setPageDividers((prev) => ({ ...newlyInitializedLayouts, ...prev }));
        }
        setStitchedStrips(collected);
        setIsBuildingStrips(false);
      }
    };

    generateStrips();
    return () => {
      cancelled = true;
    };
  }, [
    activeStage,
    selectedStripPartId,
    stitchAllPages,
    stage2PageNum,
    pdfSession,
    analysisResult,
    pageDividers,
    primaryMusicPage,
    sortedIncludedPages,
  ]);

  // Helper to get active vertical barlines (0..1000) for a strip, prioritizing custom strip overrides, then the page's shared 2D Grid verticalDividers
  const getActiveBarlinesForStrip = useCallback(
    (stripKey: string, pageNumber?: number): number[] => {
      if (customBarlinesByStripKey[stripKey] && customBarlinesByStripKey[stripKey].length >= 2) {
        return customBarlinesByStripKey[stripKey];
      }
      if (
        pageNumber !== undefined &&
        pageDividers[pageNumber]?.verticalDividers &&
        pageDividers[pageNumber].verticalDividers.length >= 2
      ) {
        return pageDividers[pageNumber].verticalDividers;
      }
      return [148, 280, 415, 550, 685, 820, 950];
    },
    [customBarlinesByStripKey, pageDividers]
  );

  // Sync barline edits made on a strip in Stage 4 back to both the strip and the page's shared 2D Measure Grid
  const updateBarlinesForStripAndPage = (
    stripKey: string,
    pageNumber: number,
    nextBars: number[]
  ) => {
    setCustomBarlinesByStripKey((prev) => ({
      ...prev,
      [stripKey]: nextBars,
    }));
    setPageDividers((prev) => {
      const layout = prev[pageNumber];
      if (!layout) return prev;
      return {
        ...prev,
        [pageNumber]: {
          ...layout,
          verticalDividers: nextBars,
        },
      };
    });
  };

  const deleteBarlineOnStrip = (stripKey: string, pageNumber: number, idx: number) => {
    const bars = getActiveBarlinesForStrip(stripKey, pageNumber);
    if (bars.length <= 2) return;
    const nextBars = bars.filter((_, i) => i !== idx);
    updateBarlinesForStripAndPage(stripKey, pageNumber, nextBars);
  };

  const resetBarlinesOnStrip = async (stripKey: string, pageNumber: number) => {
    setCustomBarlinesByStripKey((prev) => {
      const next = { ...prev };
      delete next[stripKey];
      return next;
    });
    await handleAutoDetectGapsOnCurrentPage(pageNumber);
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      processScoreFile(file, file.name);
      e.target.value = '';
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDraggingFile(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      processScoreFile(file, file.name);
    }
  };

  const filteredParts = useMemo(() => {
    if (!analysisResult) return [];
    return analysisResult.parts.filter((part) => {
      const matchesSection = sectionFilter === 'All' || part.section === sectionFilter;
      if (!matchesSection) return false;
      if (!searchQuery.trim()) return true;
      const q = searchQuery.toLowerCase();
      return (
        part.name.toLowerCase().includes(q) ||
        part.shortName.toLowerCase().includes(q) ||
        part.section.toLowerCase().includes(q) ||
        part.clef.toLowerCase().includes(q) ||
        part.transposition.toLowerCase().includes(q)
      );
    });
  }, [analysisResult, sectionFilter, searchQuery]);

  const sectionCounts = useMemo(() => {
    const counts: Record<string, number> = { All: 0 };
    if (!analysisResult) return counts;
    counts.All = analysisResult.parts.length;
    for (const p of analysisResult.parts) {
      counts[p.section] = (counts[p.section] || 0) + 1;
    }
    return counts;
  }, [analysisResult]);

  const formatFileSize = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  };

  const activePartIndex = selectedPartIndex !== null ? selectedPartIndex : hoveredPartIndex;
  const activePart =
    activePartIndex !== null && analysisResult
      ? analysisResult.parts.find((p) => p.staveIndex === activePartIndex) || null
      : null;

  const currentStage2Layout = pageDividers[stage2PageNum] || null;
  const partsById = useMemo(() => {
    const map = new Map<number, IdentifiedPart>();
    if (analysisResult) {
      for (const p of analysisResult.parts) {
        map.set(p.staveIndex, p);
      }
    }
    return map;
  }, [analysisResult]);

  const registerSoloAssistantBridge = useCallback((bridge: SoloAssistantBridge | null) => {
    soloAssistantBridgeRef.current = bridge;
  }, []);

  const studioDeskContextSnapshot = useMemo(() => {
    const selectedPartObj = partsById.get(selectedStripPartId) || analysisResult?.parts?.[0] || null;
    const selectedPartHomr = selectedPartObj
      ? homrResultsByKey[`part-${selectedPartObj.staveIndex}`]
      : null;

    return {
      appMode,
      activeStage,
      signedInUserEmail: currentUser?.email || null,
      lockPtraToOwner: Boolean(lockPtraToOwner && currentUser),
      isOrchestralTranscribing,
      isSoloTranscribing,
      orchestralProject: analysisResult
        ? {
            projectId: currentProjectId,
            fileName: currentFile?.name || null,
            title: analysisResult.title,
            composer: analysisResult.composer,
            ensembleType: analysisResult.ensembleType,
            timeSignature: analysisResult.timeSignature,
            concertFifths: scoreConcertFifths,
            concertKeyLabel: formatFifthsLabel(scoreConcertFifths),
            pageCount: analysisResult.pageCount,
            primaryMusicPage,
            includedPages: sortedIncludedPages,
            activeCanvasPage: stage2PageNum,
            selectedPartStaveIndex: selectedPartObj?.staveIndex || null,
            selectedPartName: selectedPartObj?.name || null,
            parts: analysisResult.parts.map((p) => {
              const entry = homrResultsByKey[`part-${p.staveIndex}`];
              return {
                staveIndex: p.staveIndex,
                name: p.name,
                shortName: p.shortName,
                section: p.section,
                clef: p.clef,
                transposition: p.transposition,
                percussionPreset: p.percussionPreset || null,
                isTranscribed: Boolean(entry?.musicxml),
                measureCount: entry?.summary.measureCount || 0,
              };
            }),
            selectedPartMeasuresPreview: (selectedPartHomr?.summary.measures || [])
              .slice(0, 24)
              .map((m) => ({
                number: String(m.number),
                notes: m.tokens.join(' '),
              })),
          }
        : null,
      soloWorkspace: soloAssistantBridgeRef.current?.getStateSummary() || null,
      savedProjectsShelf: savedProjects.slice(0, 15).map((sp) => ({
        id: sp.id,
        title: sp.title,
        composer: sp.composer,
        pageCount: sp.pageCount,
        partsCount: sp.partsCount,
        transcribedPartsCount: sp.transcribedPartsCount,
        storageSource: sp.storageSource,
      })),
    };
  }, [
    partsById,
    selectedStripPartId,
    analysisResult,
    homrResultsByKey,
    appMode,
    activeStage,
    currentUser,
    lockPtraToOwner,
    isOrchestralTranscribing,
    isSoloTranscribing,
    currentProjectId,
    currentFile?.name,
    scoreConcertFifths,
    primaryMusicPage,
    sortedIncludedPages,
    stage2PageNum,
    savedProjects,
  ]);

  const studioDeskContextSummaryLine = useMemo(() => {
    if (appMode === 'solo') {
      const soloSnap = soloAssistantBridgeRef.current?.getStateSummary();
      return `Solo Software · ${soloSnap?.includedPagesCount ?? 0} page(s)${
        soloSnap?.hasResult ? ` · ${soloSnap.measureCount} measures ready` : ''
      }`;
    }
    if (!analysisResult) {
      return `Orchestral Studio · Start Screen (${savedProjects.length} saved project${
        savedProjects.length === 1 ? '' : 's'
      })`;
    }
    const selPart = partsById.get(selectedStripPartId);
    return `${analysisResult.title} · Concert ${formatFifthsLabel(scoreConcertFifths)} · ${
      selPart ? `#${String(selPart.staveIndex).padStart(2, '0')} ${selPart.shortName}` : `${analysisResult.parts.length} parts`
    }`;
  }, [
    appMode,
    analysisResult,
    savedProjects.length,
    partsById,
    selectedStripPartId,
    scoreConcertFifths,
  ]);

  const handleExecuteAssistantActions = useCallback(
    async (actions: StudioAssistantAction[]): Promise<StudioActionReceipt[]> => {
      const receipts: StudioActionReceipt[] = [];

      for (const action of actions) {
        try {
          switch (action.type) {
            case 'SET_PROJECT_METADATA': {
              if (!analysisResult) {
                receipts.push({
                  ok: false,
                  summary: 'No orchestral score is currently loaded.',
                });
                break;
              }
              const nextTitle = action.title?.trim() || analysisResult.title;
              const nextComposer = action.composer?.trim() || analysisResult.composer;
              const nextEnsemble = action.ensembleType?.trim() || analysisResult.ensembleType;
              const nextTimeSig = action.timeSignature?.trim() || analysisResult.timeSignature;
              setAnalysisResult((prev) =>
                prev
                  ? {
                      ...prev,
                      title: nextTitle,
                      composer: nextComposer,
                      ensembleType: nextEnsemble,
                      timeSignature: nextTimeSig,
                    }
                  : prev
              );
              const fields: string[] = [];
              if (action.title) fields.push(`Title="${nextTitle}"`);
              if (action.composer) fields.push(`Composer="${nextComposer}"`);
              if (action.ensembleType) fields.push(`Ensemble="${nextEnsemble}"`);
              if (action.timeSignature) fields.push(`Time=${nextTimeSig}`);
              receipts.push({
                ok: true,
                summary: `Metadata updated (${fields.join(', ') || 'applied'}).`,
              });
              break;
            }

            case 'SET_CONCERT_KEY': {
              if (typeof action.concertFifths !== 'number') {
                receipts.push({ ok: false, summary: 'Missing concertFifths value.' });
                break;
              }
              const clamped = Math.max(-7, Math.min(7, Math.round(action.concertFifths)));
              handleChangeConcertKeyOnCurrentPage(clamped);
              setAnalysisResult((prev) =>
                prev ? { ...prev, keySignature: formatFifthsLabel(clamped) } : prev
              );
              receipts.push({
                ok: true,
                summary: `Concert Key → ${formatFifthsLabel(clamped)} (${
                  clamped > 0 ? `+${clamped}` : clamped
                } fifths).`,
              });
              break;
            }

            case 'UPDATE_PART': {
              if (!analysisResult) {
                receipts.push({ ok: false, summary: 'No orchestral score loaded.' });
                break;
              }
              const targetIdx = action.staveIndex || selectedStripPartId;
              const existingPart = analysisResult.parts.find((p) => p.staveIndex === targetIdx);
              if (!existingPart) {
                receipts.push({
                  ok: false,
                  summary: `Stave #${targetIdx} was not found in this score.`,
                });
                break;
              }

              const validSections: IdentifiedPart['section'][] = [
                'Woodwinds',
                'Brass',
                'Percussion',
                'Strings',
                'Keyboards',
                'Vocal',
                'Other',
              ];
              const validClefs: IdentifiedPart['clef'][] = [
                'treble',
                'bass',
                'alto',
                'tenor',
                'percussion',
              ];

              const updatedPart: IdentifiedPart = {
                ...existingPart,
                name: action.name?.trim() || existingPart.name,
                shortName: action.shortName?.trim() || existingPart.shortName,
                section:
                  action.section && validSections.includes(action.section as any)
                    ? (action.section as IdentifiedPart['section'])
                    : existingPart.section,
                clef:
                  action.clef && validClefs.includes(action.clef.toLowerCase() as any)
                    ? (action.clef.toLowerCase() as IdentifiedPart['clef'])
                    : existingPart.clef,
                transposition: action.transposition?.trim() || existingPart.transposition,
                percussionPreset:
                  action.percussionPreset?.trim() || existingPart.percussionPreset,
              };

              const updatedParts = analysisResult.parts.map((p) =>
                p.staveIndex === targetIdx ? updatedPart : p
              );
              setAnalysisResult({
                ...analysisResult,
                parts: updatedParts,
              });

              const updatedPartsMap = new Map<number, IdentifiedPart>(
                updatedParts.map((p) => [p.staveIndex, p])
              );
              setPageDividers((prev) => {
                const nextPages: Record<number, PageDividerLayout> = {};
                for (const [pageKey, state] of Object.entries(prev)) {
                  const concertF = state.concertFifths ?? scoreConcertFifths;
                  const m1StartX = state.verticalDividers[0] ?? state.systemLeftX + 55;
                  const derivedHeaders = deriveStaveHeadersFromConcertKey({
                    concertFifths: concertF,
                    slicePartIds: state.slicePartIds,
                    partsById: updatedPartsMap,
                    dividers: state.dividers,
                    systemLeftX: state.systemLeftX,
                    m1StartX,
                    hasEnsembleTimeSignature: state.hasEnsembleTimeSignature ?? false,
                  });
                  nextPages[Number(pageKey)] = {
                    ...state,
                    staveHeaders: derivedHeaders,
                  };
                }
                return nextPages;
              });

              receipts.push({
                ok: true,
                summary: `Stave #${String(targetIdx).padStart(2, '0')} → ${updatedPart.name} (${updatedPart.clef} clef, ${updatedPart.transposition}${
                  updatedPart.percussionPreset ? `, preset: ${updatedPart.percussionPreset}` : ''
                }).`,
              });
              break;
            }

            case 'EDIT_MEASURE_NOTES': {
              const measureNum = String(action.measureNumber || '1').trim();
              const tokens = String(action.noteTokens || '').trim();
              if (!tokens) {
                receipts.push({ ok: false, summary: 'No note tokens provided for measure edit.' });
                break;
              }

              const useSolo =
                action.targetMode === 'solo' || (appMode === 'solo' && !action.staveIndex);
              if (useSolo) {
                const err = soloAssistantBridgeRef.current?.editMeasureNotes(measureNum, tokens);
                if (err) {
                  receipts.push({ ok: false, summary: `Solo M.${measureNum}: ${err}` });
                } else {
                  receipts.push({
                    ok: true,
                    summary: `Solo M.${measureNum} → ${tokens}`,
                  });
                }
                break;
              }

              const targetStave = action.staveIndex || selectedStripPartId;
              const entryKey = `part-${targetStave}`;
              const err = handleSaveMeasureTextEdit(entryKey, measureNum, tokens);
              if (err) {
                receipts.push({
                  ok: false,
                  summary: `Stave #${targetStave} M.${measureNum}: ${err}`,
                });
              } else {
                const partLabel = partsById.get(targetStave)?.shortName || `Stave #${targetStave}`;
                receipts.push({
                  ok: true,
                  summary: `${partLabel} M.${measureNum} → ${tokens}`,
                });
              }
              break;
            }

            case 'SET_INCLUDED_PAGES': {
              const maxP = analysisResult?.pageCount || pdfSession?.pageCount || 1;
              if (Array.isArray(action.pages) && action.pages.length > 0) {
                const valid = Array.from(
                  new Set(
                    action.pages
                      .map((n) => Number(n))
                      .filter((n) => Number.isInteger(n) && n >= 1 && n <= maxP)
                  )
                ).sort((a, b) => a - b);
                if (valid.length > 0) {
                  setIncludedPages(valid);
                  receipts.push({
                    ok: true,
                    summary: `Included pages → ${compressPageRanges(valid)} (${valid.length} page${
                      valid.length === 1 ? '' : 's'
                    }).`,
                  });
                } else {
                  receipts.push({ ok: false, summary: 'No valid page numbers in range.' });
                }
              } else if (typeof action.startPage === 'number') {
                const endP = typeof action.endPage === 'number' ? action.endPage : action.startPage;
                applyIncludedPageRange(action.startPage, endP);
                receipts.push({
                  ok: true,
                  summary: `Included page range → ${action.startPage}–${endP}.`,
                });
              } else {
                receipts.push({ ok: false, summary: 'Specify pages or startPage/endPage.' });
              }
              break;
            }

            case 'SET_ACTIVE_STAGE': {
              if (action.appMode === 'solo' || action.appMode === 'orchestral') {
                setAppMode(action.appMode);
              }
              const validStages: ActiveStage[] = [
                'stage0_preprocess',
                'stage1_identify',
                'stage2_horizontal',
                'stage2_vertical',
                'stage3_strips',
                'stage5_homr',
              ];
              if (action.activeStage && validStages.includes(action.activeStage as ActiveStage)) {
                setActiveStage(action.activeStage as ActiveStage);
                const nextPage =
                  typeof action.pageNumber === 'number' ? action.pageNumber : stage2PageNum;
                if (
                  action.activeStage === 'stage2_horizontal' ||
                  action.activeStage === 'stage2_vertical' ||
                  action.activeStage === 'stage3_strips' ||
                  action.activeStage === 'stage5_homr'
                ) {
                  void loadStage2Page(nextPage);
                }
              } else if (typeof action.pageNumber === 'number') {
                setFocusedPreprocessPage(action.pageNumber);
                void loadStage2Page(action.pageNumber);
              }
              receipts.push({
                ok: true,
                summary: `Workspace → ${action.appMode || appMode}${
                  action.activeStage ? ` (${action.activeStage})` : ''
                }${action.pageNumber ? ` · Page ${action.pageNumber}` : ''}.`,
              });
              break;
            }

            case 'SELECT_PART': {
              if (typeof action.staveIndex !== 'number') {
                receipts.push({ ok: false, summary: 'Specify a valid staveIndex.' });
                break;
              }
              setSelectedStripPartId(action.staveIndex);
              setSelectedPartIndex(action.staveIndex);
              const partObj = partsById.get(action.staveIndex);
              receipts.push({
                ok: true,
                summary: `Selected Stave #${String(action.staveIndex).padStart(2, '0')}${
                  partObj ? ` (${partObj.name})` : ''
                }.`,
              });
              break;
            }

            case 'RUN_PROCESS': {
              const proc = action.process;
              if (proc === 'auto_detect_grid') {
                void handleAutoDetectGapsOnCurrentPage(action.pageNumber);
                receipts.push({
                  ok: true,
                  summary: `Auto-detecting stave & barline grid on Page ${
                    action.pageNumber || stage2PageNum
                  }.`,
                });
              } else if (proc === 'snap_clef_key') {
                void handleSnapClefKeyHeaderOnCurrentPage();
                receipts.push({
                  ok: true,
                  summary: `Running Measure 1 Clef & Key header snap on Page ${stage2PageNum}.`,
                });
              } else if (proc === 'sync_grid_all_pages') {
                syncCurrentDividersToAllPages();
                receipts.push({
                  ok: true,
                  summary: `Synced Page ${stage2PageNum} grid across all selected pages.`,
                });
              } else if (proc === 'transcribe_selected_part') {
                if (!analysisResult || !pdfSession) {
                  receipts.push({ ok: false, summary: 'Load an orchestral score PDF first.' });
                  break;
                }
                const targetStave = action.staveIndex || selectedStripPartId;
                const targetPart =
                  partsById.get(targetStave) || analysisResult.parts[0] || null;
                if (!targetPart) {
                  receipts.push({ ok: false, summary: 'No instrument part found to transcribe.' });
                  break;
                }
                setSelectedStripPartId(targetPart.staveIndex);
                setActiveStage('stage5_homr');
                void (async () => {
                  const strips = await extractStripsForPart(targetPart, stitchAllPages);
                  if (strips.length === 0) return;
                  const safeName = (targetPart.shortName || `part_${targetPart.staveIndex}`)
                    .replace(/[^a-zA-Z0-9_-]+/g, '_')
                    .slice(0, 40);
                  const counts = strips.map((s) =>
                    Math.max(
                      1,
                      (pageDividersRef.current[s.pageNumber]?.verticalDividers?.length ?? 5) - 1
                    )
                  );
                  await runHomrTranscription(
                    `part-${targetPart.staveIndex}`,
                    strips.map((s) => s.imageDataUrl),
                    `${safeName}_homr`,
                    targetPart,
                    undefined,
                    counts
                  );
                })();
                receipts.push({
                  ok: true,
                  summary: `Started homr transcription for #${String(targetPart.staveIndex).padStart(
                    2,
                    '0'
                  )} ${targetPart.name}.`,
                });
              } else if (proc === 'transcribe_all_parts') {
                if (!analysisResult || !pdfSession) {
                  receipts.push({ ok: false, summary: 'Load an orchestral score PDF first.' });
                  break;
                }
                setActiveStage('stage5_homr');
                void handleTranscribeAllParts();
                receipts.push({
                  ok: true,
                  summary: `Started batch homr transcription across ${analysisResult.parts.length} parts.`,
                });
              } else if (proc === 'stop_transcription') {
                await handleKillAllTranscriptions('all');
                await soloAssistantBridgeRef.current?.stopTranscription();
                receipts.push({
                  ok: true,
                  summary: 'Terminated active homr transcription jobs.',
                });
              } else if (proc === 'reidentify_page') {
                const targetPage = action.pageNumber || focusedPreprocessPage || primaryMusicPage;
                void handleReidentifyPartsOnPage(targetPage);
                receipts.push({
                  ok: true,
                  summary: `Re-identifying instrument staves on Page ${targetPage}.`,
                });
              } else if (proc === 'run_solo_transcription') {
                setAppMode('solo');
                const started = await soloAssistantBridgeRef.current?.runTranscription();
                receipts.push({
                  ok: Boolean(started),
                  summary: started
                    ? 'Started Solo Software homr transcription.'
                    : 'Solo queue has no pages or is already transcribing.',
                });
              } else if (proc === 'clear_solo_queue') {
                soloAssistantBridgeRef.current?.clearQueue();
                receipts.push({
                  ok: true,
                  summary: 'Cleared Solo Software page queue.',
                });
              } else {
                receipts.push({ ok: false, summary: `Unknown process "${proc}".` });
              }
              break;
            }

            case 'EXPORT_FILE': {
              const fmt = action.format;
              if (fmt === 'ptra') {
                if (appMode === 'solo' && !analysisResult) {
                  const ok = await soloAssistantBridgeRef.current?.exportPtra();
                  receipts.push({
                    ok: Boolean(ok),
                    summary: ok
                      ? 'Exported Solo .ptra project archive.'
                      : 'Nothing loaded in Solo Software to export.',
                  });
                } else if (analysisResult) {
                  await handleExportCurrentOrchestralPtra();
                  receipts.push({
                    ok: true,
                    summary: `Exported "${analysisResult.title}" as .ptra archive.`,
                  });
                } else {
                  const ok = await soloAssistantBridgeRef.current?.exportPtra();
                  receipts.push({
                    ok: Boolean(ok),
                    summary: ok
                      ? 'Exported Solo .ptra project archive.'
                      : 'Load a project before exporting a .ptra file.',
                  });
                }
              } else if (fmt === 'parts_zip') {
                if (!analysisResult || transcribedIndividualParts.length === 0) {
                  receipts.push({
                    ok: false,
                    summary: 'Transcribe at least one part before exporting the Parts .zip bundle.',
                  });
                } else {
                  await handleDownloadPartsZip();
                  receipts.push({
                    ok: true,
                    summary: 'Exported orchestral Parts & Full Score .zip bundle.',
                  });
                }
              } else if (fmt === 'full_score_xml') {
                if (!combinedFullScore) {
                  receipts.push({
                    ok: false,
                    summary: 'Transcribe parts first to export Full Score .musicxml.',
                  });
                } else {
                  triggerMusicXmlDownload(combinedFullScore.musicxml, combinedFullScore.filename);
                  receipts.push({
                    ok: true,
                    summary: `Downloaded ${combinedFullScore.filename}.`,
                  });
                }
              } else if (fmt === 'full_score_midi') {
                if (!combinedFullScore) {
                  receipts.push({
                    ok: false,
                    summary: 'Transcribe parts first to export Full Score .mid.',
                  });
                } else {
                  triggerMidiDownload(combinedFullScore.musicxml, combinedFullScore.filename);
                  receipts.push({
                    ok: true,
                    summary: `Downloaded Full Score MIDI.`,
                  });
                }
              } else if (fmt === 'part_xml' || fmt === 'part_midi') {
                const targetStave = action.staveIndex || selectedStripPartId;
                const entry = homrResultsByKey[`part-${targetStave}`];
                if (!entry?.musicxml) {
                  receipts.push({
                    ok: false,
                    summary: `Stave #${targetStave} has not been transcribed yet.`,
                  });
                } else if (fmt === 'part_xml') {
                  triggerMusicXmlDownload(entry.musicxml, entry.filename);
                  receipts.push({ ok: true, summary: `Downloaded ${entry.filename}.` });
                } else {
                  triggerMidiDownload(entry.musicxml, entry.filename);
                  receipts.push({
                    ok: true,
                    summary: `Downloaded MIDI for Stave #${targetStave}.`,
                  });
                }
              } else if (fmt === 'solo_xml') {
                const ok = soloAssistantBridgeRef.current?.exportXml();
                receipts.push({
                  ok: Boolean(ok),
                  summary: ok ? 'Downloaded Solo MusicXML.' : 'No Solo transcription ready.',
                });
              } else if (fmt === 'solo_midi') {
                const ok = soloAssistantBridgeRef.current?.exportMidi();
                receipts.push({
                  ok: Boolean(ok),
                  summary: ok ? 'Downloaded Solo MIDI.' : 'No Solo transcription ready.',
                });
              } else if (fmt === 'save_project') {
                await handleSaveCurrentProject(false);
                receipts.push({
                  ok: Boolean(analysisResult),
                  summary: analysisResult
                    ? `Saved "${analysisResult.title}" project state.`
                    : 'No active orchestral score to save.',
                });
              } else {
                receipts.push({ ok: false, summary: `Unsupported export format "${fmt}".` });
              }
              break;
            }

            case 'SET_OWNER_LOCK': {
              const wantLocked = Boolean(action.locked);
              if (wantLocked && !currentUser) {
                void handleGoogleSignIn();
                receipts.push({
                  ok: false,
                  summary: 'Sign in with Google to enable AES-256-GCM Owner Lock on .ptra exports.',
                });
                break;
              }
              setLockPtraToOwner(wantLocked);
              soloAssistantBridgeRef.current?.setOwnerLock(wantLocked);
              receipts.push({
                ok: true,
                summary: wantLocked
                  ? `Owner Lock armed for ${currentUser?.email || 'owner account'}.`
                  : 'Owner Lock disarmed.',
              });
              break;
            }

            case 'MANAGE_SAVED_PROJECT': {
              const query = (action.titleQuery || '').toLowerCase().trim();
              const matched = savedProjects.find(
                (p) =>
                  (action.projectId && p.id === action.projectId) ||
                  (query && p.title.toLowerCase().includes(query))
              );
              if (!matched) {
                receipts.push({
                  ok: false,
                  summary: 'Matching project was not found in the Saved Projects shelf.',
                });
                break;
              }
              if (action.operation === 'resume') {
                await handleResumeSavedProject(matched.id);
                receipts.push({ ok: true, summary: `Resumed project "${matched.title}".` });
              } else if (action.operation === 'delete') {
                await handleDeleteSavedProject(matched.id);
                receipts.push({ ok: true, summary: `Deleted saved project "${matched.title}".` });
              } else if (action.operation === 'export_ptra') {
                await handleExportSavedProjectPtra(matched.id);
                receipts.push({
                  ok: true,
                  summary: `Exported "${matched.title}" as .ptra archive.`,
                });
              } else {
                receipts.push({
                  ok: false,
                  summary: `Unknown saved project operation "${action.operation}".`,
                });
              }
              break;
            }

            case 'UPDATE_SOLO_OPTIONS': {
              soloAssistantBridgeRef.current?.updateOptions({
                detectTitle: action.detectTitle,
                largePage: action.largePage,
                runRhythmCheck: action.runRhythmCheck,
                metronomeBpm: action.metronomeBpm,
                tempoBpm: action.tempoBpm,
              });
              receipts.push({
                ok: true,
                summary: 'Updated Solo Software homr options.',
              });
              break;
            }
          }
        } catch (err: any) {
          receipts.push({
            ok: false,
            summary: err?.message || `Failed executing ${action.type}.`,
          });
        }
      }

      return receipts;
    },
    [
      analysisResult,
      handleChangeConcertKeyOnCurrentPage,
      selectedStripPartId,
      scoreConcertFifths,
      appMode,
      handleSaveMeasureTextEdit,
      partsById,
      pdfSession,
      applyIncludedPageRange,
      stage2PageNum,
      loadStage2Page,
      handleAutoDetectGapsOnCurrentPage,
      handleSnapClefKeyHeaderOnCurrentPage,
      syncCurrentDividersToAllPages,
      extractStripsForPart,
      stitchAllPages,
      runHomrTranscription,
      handleTranscribeAllParts,
      handleKillAllTranscriptions,
      focusedPreprocessPage,
      primaryMusicPage,
      handleReidentifyPartsOnPage,
      handleExportCurrentOrchestralPtra,
      transcribedIndividualParts.length,
      handleDownloadPartsZip,
      combinedFullScore,
      homrResultsByKey,
      handleSaveCurrentProject,
      currentUser,
      handleGoogleSignIn,
      savedProjects,
      handleResumeSavedProject,
      handleDeleteSavedProject,
      handleExportSavedProjectPtra,
    ]
  );

  return (
    <div
      className="min-h-screen flex flex-col bg-black text-neutral-100"
      onDragOver={(e) => {
        if (appMode !== 'orchestral') return;
        e.preventDefault();
        setIsDraggingFile(true);
      }}
      onDragLeave={() => {
        if (appMode !== 'orchestral') return;
        setIsDraggingFile(false);
      }}
      onDrop={(e) => {
        if (appMode !== 'orchestral') return;
        handleDrop(e);
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept=".ptra,.pdf,application/pdf,image/png,image/jpeg,image/webp"
        onChange={handleFileChange}
        className="hidden"
      />
      <input
        ref={ptraInputRef}
        type="file"
        accept=".ptra"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) {
            void handleImportPtraFile(f);
          }
          e.target.value = '';
        }}
        className="hidden"
      />

      {/* Top Bar Contract: Strictly 3 zones separated by gap-8 on PC (lg:), with mobile/tablet step bar below on < 1024px */}
      <header className="md3-top-app-bar sticky top-0 z-30">
        <div className="flex items-center justify-between gap-2 sm:gap-4 lg:gap-8 px-3.5 py-2.5 lg:px-6 lg:py-3.5">
          {/* Zone 1: Brand mark & editorial wordmark */}
          <a
            href="#workspace"
            onClick={(e) => {
              e.preventDefault();
              setAppMode('orchestral');
              setActiveStage('stage0_preprocess');
            }}
            className="inline-flex items-center gap-2 lg:gap-2.5 whitespace-nowrap shrink-0 group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70 rounded-md"
          >
            <svg
              width="20"
              height="16"
              viewBox="0 0 20 16"
              fill="none"
              aria-hidden="true"
              className="shrink-0"
            >
              <line x1="0" y1="2" x2="20" y2="2" stroke="#525252" strokeWidth="1" />
              <line x1="0" y1="5" x2="20" y2="5" stroke="#525252" strokeWidth="1" />
              <line x1="0" y1="8" x2="20" y2="8" stroke="#fbbf24" strokeWidth="1.25" />
              <line x1="0" y1="11" x2="20" y2="11" stroke="#525252" strokeWidth="1" />
              <line x1="0" y1="14" x2="20" y2="14" stroke="#525252" strokeWidth="1" />
              <rect x="6" y="1" width="1.5" height="14" fill="#e5e5e5" />
              <rect x="14" y="1" width="1.5" height="14" fill="#fbbf24" />
            </svg>
            <span className="font-display text-base lg:text-lg font-medium tracking-tight text-neutral-100 group-hover:text-white transition-colors">
              Partitura
            </span>
          </a>

          {/* Zone 2 (PC Webapp >= 1024px): Pixel Pill Dock & Solid Amber Stadium Indicators */}
          <nav
            aria-label="Workspace navigation"
            className="hidden lg:flex items-center gap-1 md3-nav-dock text-[13px] font-medium"
          >
            {appMode === 'solo' ? (
              <>
                <button
                  type="button"
                  onClick={() => setAppMode('orchestral')}
                  className="md3-nav-pill whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Orchestral Studio
                </button>
                <button
                  type="button"
                  onClick={() => setAppMode('solo')}
                  className="md3-nav-pill md3-nav-pill-active whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Solo Software
                </button>
              </>
            ) : (
              <>
                {(
                  [
                    { id: 'stage0_preprocess', num: '01', label: 'Pre-process', needsScore: false },
                    { id: 'stage1_identify', num: '02', label: 'Identify', needsScore: true },
                    { id: 'stage2_horizontal', num: '03', label: 'Staves', needsScore: true },
                    { id: 'stage2_vertical', num: '04', label: 'Barlines', needsScore: true },
                    { id: 'stage3_strips', num: '05', label: 'Strips', needsScore: true },
                    { id: 'stage5_homr', num: '06', label: 'Transcribe', needsScore: true },
                  ] as const
                ).map((step) => {
                  const isActive = activeStage === step.id;
                  const isDisabled = step.needsScore && !analysisResult;
                  return (
                    <button
                      key={step.id}
                      type="button"
                      disabled={isDisabled}
                      onClick={() => {
                        setActiveStage(step.id);
                        if (
                          step.id === 'stage2_horizontal' ||
                          step.id === 'stage2_vertical' ||
                          step.id === 'stage3_strips' ||
                          step.id === 'stage5_homr'
                        ) {
                          loadStage2Page(
                            sortedIncludedPages.includes(stage2PageNum)
                              ? stage2PageNum
                              : sortedIncludedPages[0] || primaryMusicPage
                          );
                        }
                      }}
                      className={`md3-nav-pill whitespace-nowrap shrink-0 inline-flex items-baseline gap-1.5 cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed ${
                        isActive ? 'md3-nav-pill-active' : ''
                      }`}
                    >
                      <span
                        className={`font-mono text-[11px] tabular-nums ${
                          isActive ? 'text-amber-400 font-bold' : 'text-neutral-500'
                        }`}
                      >
                        {step.num}
                      </span>
                      <span>{step.label}</span>
                    </button>
                  );
                })}
                <span className="h-4 w-px bg-neutral-800 shrink-0 mx-1" aria-hidden="true" />
                <button
                  type="button"
                  onClick={() => setAppMode('solo')}
                  className="md3-nav-pill whitespace-nowrap shrink-0 cursor-pointer text-neutral-300 hover:text-neutral-100"
                >
                  Solo Software
                </button>
              </>
            )}
          </nav>

          {/* Zone 3: Optional Google Cloud Account + Emergency Killswitch + Primary Upload Action */}
          <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
            {currentUser ? (
              <div className="flex items-center gap-1.5 sm:gap-2 px-2 sm:px-2.5 py-1.5 bg-neutral-950 border border-neutral-800 rounded-lg text-xs">
                <Cloud className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                <span
                  className="hidden sm:inline font-mono text-neutral-300 max-w-[140px] truncate"
                  title={currentUser.email || ''}
                >
                  {currentUser.displayName || currentUser.email || 'Cloud Account'}
                </span>
                <span className="hidden sm:inline text-neutral-700" aria-hidden="true">·</span>
                <button
                  type="button"
                  onClick={() => void handleGoogleSignOut()}
                  title="Sign out (falls back to local browser project saves)"
                  className="text-neutral-400 hover:text-neutral-100 inline-flex items-center gap-1 whitespace-nowrap cursor-pointer"
                >
                  <LogOut className="w-3 h-3" />
                  <span className="hidden sm:inline">Sign out</span>
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={isSigningIn}
                onClick={() => void handleGoogleSignIn()}
                title="Optional: Sign in with Google to sync project saves to the cloud (otherwise projects save to your browser automatically)"
                className="md3-btn-outlined px-2.5 sm:px-3 py-2 text-xs font-medium text-neutral-200 whitespace-nowrap shrink-0 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {isSigningIn ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                ) : (
                  <LogIn className="w-3.5 h-3.5 text-amber-400" />
                )}
                <span className="sm:hidden">Sign In</span>
                <span className="hidden sm:inline">Google Sign In (Optional)</span>
              </button>
            )}
            {(isOrchestralTranscribing || isSoloTranscribing) && (
              <button
                type="button"
                onClick={() => handleKillAllTranscriptions('all')}
                title="Immediately terminate running homr transcription process(es) on the server"
                className="md3-btn-tonal-danger px-2.5 sm:px-3 py-2 text-xs font-semibold whitespace-nowrap shrink-0 flex items-center gap-1.5 cursor-pointer"
              >
                <Square className="w-3 h-3 fill-current text-rose-300" />
                <span className="sm:hidden">Kill</span>
                <span className="hidden sm:inline">
                  {isOrchestralTranscribing && isSoloTranscribing
                    ? 'Kill All homr (2)'
                    : 'Kill Transcription'}
                </span>
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleInstallDesktopPwa()}
              title="Install Partitura as a Chrome desktop app (enables double-clicking .ptra files on your computer)"
              className="md3-btn-tonal px-2.5 sm:px-3 py-2 text-xs font-medium whitespace-nowrap shrink-0 flex items-center gap-1.5 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5 text-amber-400" />
              <span className="sm:hidden">Install</span>
              <span className="hidden sm:inline">Install App</span>
            </button>
            <button
              type="button"
              onClick={() => setIsStudioDeskOpen((prev) => !prev)}
              title="Open on-call Studio Desk operator (Cmd/Ctrl + K)"
              aria-expanded={isStudioDeskOpen}
              className={`px-2.5 sm:px-3 py-2 text-xs font-mono whitespace-nowrap shrink-0 flex items-center gap-1.5 cursor-pointer ${
                isStudioDeskOpen
                  ? 'md3-btn-tonal'
                  : 'md3-btn-outlined text-neutral-400 hover:text-neutral-200'
              }`}
            >
              <Terminal className="w-3.5 h-3.5 text-neutral-400" />
              <span>Desk</span>
            </button>
            <button
              type="button"
              onClick={() =>
                appMode === 'solo'
                  ? soloFileInputRef.current?.click()
                  : fileInputRef.current?.click()
              }
              className="md3-btn-filled px-3 sm:px-4 py-2 text-xs font-semibold whitespace-nowrap shrink-0 flex items-center gap-1.5 sm:gap-2 cursor-pointer"
            >
              <FileUp className="w-3.5 h-3.5" />
              <span className="sm:hidden">{appMode === 'solo' ? 'Upload' : 'Upload PDF'}</span>
              <span className="hidden sm:inline">
                {appMode === 'solo' ? 'Upload Solo Score' : 'Upload Score PDF'}
              </span>
            </button>
          </div>
        </div>

        {/* Mobile & Tablet ONLY (< 1024px) Touch-Scrollable Step & Mode Navigation Bar */}
        <nav
          aria-label="Mobile and tablet workspace navigation"
          className="lg:hidden flex items-center gap-1.5 px-3.5 py-2 border-t border-neutral-800/80 bg-neutral-950/95 overflow-x-auto"
        >
          {appMode === 'solo' ? (
            <>
              <button
                type="button"
                onClick={() => setAppMode('orchestral')}
                className="md3-nav-pill text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer"
              >
                ← Orchestral Studio
              </button>
              <button
                type="button"
                onClick={() => setAppMode('solo')}
                className="md3-nav-pill md3-nav-pill-active text-xs whitespace-nowrap shrink-0 cursor-pointer"
              >
                Solo Software
              </button>
            </>
          ) : (
            <>
              {(
                [
                  { id: 'stage0_preprocess', num: '01', label: 'Pre-process', needsScore: false },
                  { id: 'stage1_identify', num: '02', label: 'Identify', needsScore: true },
                  { id: 'stage2_horizontal', num: '03', label: 'Staves', needsScore: true },
                  { id: 'stage2_vertical', num: '04', label: 'Barlines', needsScore: true },
                  { id: 'stage3_strips', num: '05', label: 'Strips', needsScore: true },
                  { id: 'stage5_homr', num: '06', label: 'Transcribe', needsScore: true },
                ] as const
              ).map((step) => {
                const isActive = activeStage === step.id;
                const isDisabled = step.needsScore && !analysisResult;
                return (
                  <button
                    key={`mob-${step.id}`}
                    type="button"
                    disabled={isDisabled}
                    onClick={() => {
                      setActiveStage(step.id);
                      if (
                        step.id === 'stage2_horizontal' ||
                        step.id === 'stage2_vertical' ||
                        step.id === 'stage3_strips' ||
                        step.id === 'stage5_homr'
                      ) {
                        loadStage2Page(
                          sortedIncludedPages.includes(stage2PageNum)
                            ? stage2PageNum
                            : sortedIncludedPages[0] || primaryMusicPage
                        );
                      }
                    }}
                    className={`md3-nav-pill text-xs whitespace-nowrap shrink-0 inline-flex items-baseline gap-1.5 cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed ${
                      isActive ? 'md3-nav-pill-active' : ''
                    }`}
                  >
                    <span
                      className={`font-mono text-[11px] tabular-nums ${
                        isActive ? 'text-amber-400 font-bold' : 'text-neutral-500'
                      }`}
                    >
                      {step.num}
                    </span>
                    <span>{step.label}</span>
                  </button>
                );
              })}
              <span className="h-4 w-px bg-neutral-800 shrink-0 mx-0.5" aria-hidden="true" />
              <button
                type="button"
                onClick={() => setAppMode('solo')}
                className="md3-btn-tonal px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer"
              >
                Solo Software
              </button>
            </>
          )}
        </nav>
      </header>

      {/* Drag-and-drop overlay (Orchestral mode) */}
      {appMode === 'orchestral' && isDraggingFile && (
        <div className="fixed inset-0 z-50 bg-black/90 backdrop-blur-sm flex items-center justify-center p-8">
          <div className="max-w-lg w-full border border-amber-400/60 bg-neutral-950 rounded-xl p-10 text-center">
            <FileUp className="w-9 h-9 text-amber-400 mx-auto mb-4" />
            <h2 className="font-display text-2xl font-medium text-neutral-100 mb-2">
              Drop Orchestral Score PDF or .ptra Project
            </h2>
            <p className="text-sm text-neutral-400 leading-relaxed">
              Identifies every instrument part on the first music page, or reopens an exported .ptra project archive with all MusicXML, MIDI, and text note previews.
            </p>
          </div>
        </div>
      )}

      {/* Contextual Score Strip & Stage Progression Action */}
      {appMode === 'orchestral' && analysisResult && (
        <section className="md3-sub-app-bar px-6 py-3.5">
          <div className="max-w-[1600px] mx-auto flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <h1 className="font-display text-xl font-medium tracking-tight text-neutral-100 truncate">
                  {analysisResult.title}
                </h1>
                <span className="text-neutral-600" aria-hidden="true">·</span>
                <span className="text-sm text-neutral-300">{analysisResult.composer}</span>
              </div>
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-neutral-400 mt-0.5 font-mono tabular-nums">
                <span>{analysisResult.ensembleType}</span>
                <span aria-hidden="true">·</span>
                <span>{analysisResult.partsCount} Staves</span>
                <span aria-hidden="true">·</span>
                <span>{analysisResult.keySignature}</span>
                <span aria-hidden="true">·</span>
                <span>Time {analysisResult.timeSignature}</span>
                <span aria-hidden="true">·</span>
                <span className="text-amber-300">
                  {sortedIncludedPages.length}/{analysisResult.pageCount} Pages Selected ({compressPageRanges(sortedIncludedPages)})
                </span>
                {currentFile && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>
                      {currentFile.name} ({formatFileSize(currentFile.size)})
                    </span>
                  </>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handleToggleOwnerLock}
                title={
                  currentUser
                    ? lockPtraToOwner
                      ? `Owner Lock ON: exported .ptra files are AES-256-GCM encrypted so only ${currentUser.email} can open them inside Partitura`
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
                <span>{lockPtraToOwner && currentUser ? 'Locked to Owner' : 'Lock .ptra'}</span>
              </button>
              <button
                type="button"
                disabled={isExportingPtra}
                onClick={() => void handleExportCurrentOrchestralPtra()}
                title="Package the complete project (source PDF, grid layout, MusicXML, MIDI, and text note previews) into a single .ptra archive"
                className="md3-btn-outlined px-3 py-2 text-xs font-medium text-neutral-100 whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {isExportingPtra ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                ) : (
                  <FolderArchive className="w-3.5 h-3.5 text-amber-400" />
                )}
                <span>{isExportingPtra ? 'Building .ptra...' : 'Export .ptra'}</span>
              </button>
              <button
                type="button"
                disabled={isSavingProject}
                onClick={() => void handleSaveCurrentProject(false)}
                title={
                  lastSavedAt
                    ? `Auto-saved at ${new Date(lastSavedAt).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}`
                    : 'Save current score project locally'
                }
                className="md3-btn-outlined px-3 py-2 text-xs font-medium text-neutral-200 whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {isSavingProject ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                ) : (
                  <Save className="w-3.5 h-3.5 text-emerald-400" />
                )}
                <span>{lastSavedAt ? 'Saved' : 'Save Project'}</span>
              </button>
              <button
                type="button"
                onClick={handleCloseScoreToStart}
                title="Save and return to Start Menu / Saved Projects"
                className="md3-btn-outlined px-3 py-2 text-xs font-medium text-neutral-400 hover:text-neutral-200 whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 cursor-pointer"
              >
                <FolderOpen className="w-3.5 h-3.5" />
                <span>Projects</span>
              </button>
              {activeStage === 'stage0_preprocess' && (
                <button
                  type="button"
                  onClick={() => {
                    setActiveStage('stage1_identify');
                  }}
                  className="md3-btn-filled px-3.5 py-2 text-xs font-semibold whitespace-nowrap shrink-0 flex items-center gap-1.5 cursor-pointer"
                >
                  <span>Next: 02. Identify Parts</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              )}
              {activeStage === 'stage1_identify' && (
                <>
                  <button
                    type="button"
                    onClick={() => setActiveStage('stage0_preprocess')}
                    className="md3-btn-outlined px-3.5 py-2 text-xs font-medium text-neutral-200 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    ← Back to Pre-process
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setActiveStage('stage2_horizontal');
                      loadStage2Page(
                        sortedIncludedPages.includes(stage2PageNum)
                          ? stage2PageNum
                          : sortedIncludedPages[0] || primaryMusicPage
                      );
                    }}
                    className="md3-btn-filled px-3.5 py-2 text-xs font-semibold whitespace-nowrap shrink-0 flex items-center gap-1.5 cursor-pointer"
                  >
                    <span>Next: 03. Horizontal Staves</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </>
              )}
              {activeStage === 'stage2_horizontal' && (
                <>
                  <button
                    type="button"
                    onClick={() => setActiveStage('stage1_identify')}
                    className="md3-btn-outlined px-3.5 py-2 text-xs font-medium text-neutral-200 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    ← Back to Identify
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setActiveStage('stage2_vertical');
                      loadStage2Page(stage2PageNum);
                    }}
                    className="md3-btn-filled px-3.5 py-2 text-xs font-semibold whitespace-nowrap shrink-0 flex items-center gap-1.5 cursor-pointer"
                  >
                    <span>Next: 04. Vertical Dividers</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </>
              )}
              {activeStage === 'stage2_vertical' && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setActiveStage('stage2_horizontal');
                      loadStage2Page(stage2PageNum);
                    }}
                    className="md3-btn-outlined px-3.5 py-2 text-xs font-medium text-neutral-200 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    ← Back to Horizontal Staves
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setActiveStage('stage3_strips');
                      loadStage2Page(stage2PageNum);
                    }}
                    className="md3-btn-filled px-3.5 py-2 text-xs font-semibold whitespace-nowrap shrink-0 flex items-center gap-1.5 cursor-pointer"
                  >
                    <LayoutGrid className="w-3.5 h-3.5" />
                    <span>Next: 05. Edit Strips</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </>
              )}
              {activeStage === 'stage3_strips' && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setActiveStage('stage2_vertical');
                      loadStage2Page(stage2PageNum);
                    }}
                    className="md3-btn-outlined px-3.5 py-2 text-xs font-medium text-neutral-200 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    ← Back to Vertical Dividers
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setActiveStage('stage5_homr');
                      loadStage2Page(stage2PageNum);
                    }}
                    className="md3-btn-filled px-3.5 py-2 text-xs font-semibold whitespace-nowrap shrink-0 flex items-center gap-1.5 cursor-pointer"
                  >
                    <Music className="w-3.5 h-3.5" />
                    <span>Next: 06. Transcribe (homr)</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </>
              )}
              {activeStage === 'stage5_homr' && (
                <button
                  type="button"
                  onClick={() => {
                    setActiveStage('stage3_strips');
                    loadStage2Page(stage2PageNum);
                  }}
                  className="md3-btn-outlined px-3.5 py-2 text-xs font-medium text-neutral-200 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  ← Back to Edit Strips
                </button>
              )}
            </div>
          </div>
        </section>
      )}

      {/* Progress Banner (when score already loaded and re-analyzing) */}
      {appMode === 'orchestral' && isAnalyzing && renderedPage && (
        <div className="border-b border-amber-500/30 bg-amber-500/10 px-6 py-2.5">
          <div className="max-w-[1600px] mx-auto flex items-center justify-between gap-4">
            <div className="flex items-center gap-2.5 text-xs text-amber-200 font-medium">
              <Loader2 className="w-4 h-4 animate-spin text-amber-400 shrink-0" />
              <span>{progressStatus || 'Scanning score page...'}</span>
            </div>
            <span className="text-xs font-mono tabular-nums text-amber-300">{progressPct}%</span>
          </div>
        </div>
      )}

      {/* Sync Notification Banner */}
      {appMode === 'orchestral' && syncedBannerText && (
        <div className="border-b border-emerald-500/30 bg-emerald-500/10 px-6 py-2">
          <div className="max-w-[1600px] mx-auto flex items-center gap-2 text-xs text-emerald-300 font-medium">
            <CopyCheck className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{syncedBannerText}</span>
          </div>
        </div>
      )}

      {/* Error Banner */}
      {appMode === 'orchestral' && errorMessage && (
        <div className="border-b border-rose-500/30 bg-rose-500/10 px-6 py-3">
          <div className="max-w-[1600px] mx-auto flex items-center justify-between gap-4">
            <div className="flex items-center gap-2.5 text-xs text-rose-200">
              <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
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
        </div>
      )}

      {/* Main Content Viewport */}
      <main className="flex-1 max-w-[1600px] w-full mx-auto px-6 py-6">
        <div className={appMode === 'solo' ? 'block' : 'hidden'}>
          <SoloWorkspace
            fileInputRef={soloFileInputRef}
            onSwitchToOrchestral={() => setAppMode('orchestral')}
            onTranscribingChange={setIsSoloTranscribing}
            killSignal={soloKillSignal}
            currentUser={currentUser}
            onRequestGoogleSignIn={() => void handleGoogleSignIn()}
            onImportOrchestralPtra={(file) => void handleImportPtraFile(file)}
            externalDraftReloadSignal={soloDraftReloadSignal}
            onRegisterAssistantBridge={registerSoloAssistantBridge}
          />
        </div>

        <div className={appMode === 'orchestral' ? 'block' : 'hidden'}>
        {!renderedPage && !analysisResult && !isAnalyzing ? (
          <div className="max-w-[1440px] mx-auto pt-4 lg:pt-8 pb-10 space-y-10">
            {/* Asymmetric Editorial Hero Split */}
            <section className="grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-10 items-stretch">
              {/* Left Column (7 cols): Editorial Headline + Interactive Dropzone */}
              <div className="lg:col-span-7 flex flex-col justify-between gap-8">
                <div className="space-y-5 pt-1">
                  <p className="text-xs font-mono tracking-[0.14em] uppercase text-amber-400/90">
                    Orchestral Score to MusicXML
                  </p>
                  <h1 className="font-display text-[clamp(2.35rem,3.9vw,3.55rem)] leading-[1.06] tracking-[-0.02em] text-neutral-100 text-balance">
                    Turn full orchestral scores into playable MusicXML parts.
                  </h1>
                  <p className="text-[15px] leading-relaxed text-neutral-400 max-w-xl">
                    Drop any multi-page conductor&apos;s score PDF or a saved <span className="font-mono text-neutral-300">.ptra</span> project archive. Partitura identifies every instrument stave, derives written keys from a single concert pitch, and transcribes clean strips directly in the app with built-in <span className="font-mono text-neutral-300">homr</span>.
                  </p>
                </div>

                {/* Primary Interactive Upload Dropzone */}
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
                  className="md3-card-interactive p-6 group cursor-pointer"
                >
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-5">
                    <div className="flex items-start gap-4 min-w-0">
                      <div className="w-11 h-11 rounded-full bg-neutral-900 border border-neutral-800 text-amber-400 flex items-center justify-center shrink-0 transition-transform group-hover:scale-105">
                        <FileUp className="w-5 h-5 stroke-[2]" />
                      </div>
                      <div className="min-w-0">
                        <h2 className="text-base font-semibold text-neutral-100">
                          Drop a full score PDF or .ptra project file anywhere, or browse files
                        </h2>
                        <p className="text-xs text-neutral-400 mt-1 leading-relaxed">
                          Automatically detects the first music page, maps every stave top-to-bottom, or restores a complete .ptra project archive.
                        </p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleInstallDesktopPwa();
                        }}
                        title="Install Partitura as a Chrome desktop app so double-clicking .ptra files opens them directly"
                        className="md3-btn-outlined px-4 py-2.5 text-xs font-medium text-neutral-200 inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        <Download className="w-3.5 h-3.5 text-amber-400" />
                        <span>Install App</span>
                      </button>

                      <button
                        type="button"
                        disabled={isImportingPtra}
                        onClick={(e) => {
                          e.stopPropagation();
                          ptraInputRef.current?.click();
                        }}
                        className="md3-btn-outlined px-4 py-2.5 text-xs font-medium text-neutral-200 inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                      >
                        {isImportingPtra ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                        ) : (
                          <FolderOpen className="w-3.5 h-3.5 text-amber-400" />
                        )}
                        <span>Open .ptra</span>
                      </button>

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          fileInputRef.current?.click();
                        }}
                        className="md3-btn-filled px-5 py-2.5 text-xs font-semibold inline-flex items-center justify-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        <FileUp className="w-4 h-4" />
                        <span>Select Score PDF</span>
                      </button>
                    </div>
                  </div>

                  <div className="mt-5 pt-4 border-t border-neutral-800/80 flex flex-wrap items-center justify-between gap-3 text-xs font-mono text-neutral-500">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span>PDF · .PTRA · PNG · JPEG</span>
                      <span aria-hidden="true">·</span>
                      <span>Owner-lockable .ptra archives</span>
                      <span aria-hidden="true">·</span>
                      <span>Single concert-key transposition</span>
                    </div>
                    <span className="text-neutral-400">Built-in homr OMR</span>
                  </div>
                </div>

                {/* Dedicated Solo Software Launcher Bar */}
                <div className="md3-card-elevated px-6 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div className="flex items-center gap-3.5 min-w-0">
                    <div className="w-10 h-10 rounded-full bg-neutral-900 border border-neutral-800 flex items-center justify-center shrink-0">
                      <Music className="w-4 h-4 text-amber-400" />
                    </div>
                    <div className="min-w-0">
                      <h2 className="text-sm font-semibold text-neutral-100">
                        Working with piano, vocal, or solo sheet music?
                      </h2>
                      <p className="text-xs text-neutral-400 mt-0.5 leading-relaxed">
                        Skip orchestral stave slicing and run native full-page <span className="font-mono text-neutral-200">homr</span> directly with all built-in flags.
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setAppMode('solo')}
                    className="md3-btn-outlined px-4 py-2 text-xs font-semibold text-neutral-100 inline-flex items-center justify-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Music className="w-3.5 h-3.5 text-amber-400" />
                    <span>Run Solo Software</span>
                    <ArrowRight className="w-3.5 h-3.5 text-neutral-400" />
                  </button>
                </div>
              </div>

              {/* Right Column (5 cols): Editorial Framed Score Photograph */}
              <div className="lg:col-span-5">
                <div className="relative h-full min-h-[300px] lg:min-h-[420px] rounded-xl overflow-hidden border border-neutral-800 bg-neutral-950">
                  {!heroImgError ? (
                    <img
                      src={heroScoreImg}
                      alt="Engraved orchestral symphony full score illuminated on a dark wooden conductor stand"
                      referrerPolicy="no-referrer"
                      onError={() => setHeroImgError(true)}
                      className="w-full h-full object-cover object-center"
                    />
                  ) : (
                    <div className="w-full h-full bg-neutral-950 flex flex-col justify-center gap-3 px-10">
                      {[0, 1, 2, 3, 4].map((lineIdx) => (
                        <div
                          key={lineIdx}
                          className={`h-px w-full ${
                            lineIdx === 2 ? 'bg-amber-400/60' : 'bg-neutral-800'
                          }`}
                        />
                      ))}
                    </div>
                  )}
                  <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/20 to-transparent pointer-events-none" />
                  <div className="absolute inset-x-0 bottom-0 p-5 flex items-end justify-between gap-4">
                    <div>
                      <p className="font-display text-base text-neutral-100 leading-snug">
                        Conductor&apos;s Score Studio
                      </p>
                      <p className="text-[11px] font-mono text-neutral-400 mt-0.5">
                        Staves · Barlines · Written Keys · MusicXML · .PTRA
                      </p>
                    </div>
                  </div>
                </div>
              </div>
            </section>

            {/* Saved Orchestral Projects & .ptra Archive Shelf (Hybrid Google Cloud + Browser Local Fallback) */}
            <section className="space-y-3.5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-baseline gap-2.5">
                  <h2 className="text-xs font-mono tracking-[0.12em] uppercase text-neutral-400">
                    Saved Score Projects &amp; .ptra Archives ({savedProjects.length})
                  </h2>
                  <span className="text-xs text-neutral-500">
                    {currentUser
                      ? `Google Cloud sync active (${currentUser.email}) with automatic local browser fallback`
                      : 'Saved locally in this browser · sign in with Google anytime to sync or Owner-Lock .ptra files'}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => void handleInstallDesktopPwa()}
                    title="Install Partitura as a desktop app so double-clicking .ptra files in Finder or Windows Explorer opens them directly"
                    className="md3-btn-tonal px-3 py-1.5 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5 text-amber-400" />
                    <span>Install App (Double-Click .ptra)</span>
                  </button>

                  <button
                    type="button"
                    disabled={isImportingPtra}
                    onClick={() => ptraInputRef.current?.click()}
                    title="Import an existing .ptra project archive file into Partitura"
                    className="md3-btn-outlined px-3 py-1.5 text-xs font-medium text-neutral-200 inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-50"
                  >
                    {isImportingPtra ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                    ) : (
                      <FolderOpen className="w-3.5 h-3.5 text-amber-400" />
                    )}
                    <span>Open .ptra File</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleToggleOwnerLock}
                    title={
                      currentUser
                        ? lockPtraToOwner
                          ? `Owner Lock ON: exported .ptra files are AES-256-GCM encrypted so only ${currentUser.email} can open them in Partitura`
                          : 'Click to lock exported .ptra files to your Google Account'
                        : 'Sign in with Google to lock exported .ptra files to your owner account'
                    }
                    className={`px-3 py-1.5 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer ${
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

                  {currentUser && savedProjects.some((p) => p.storageSource === 'local') && (
                    <button
                      type="button"
                      disabled={isSyncingCloud}
                      onClick={() => void handleSyncLocalToCloud()}
                      className="md3-btn-tonal px-3 py-1.5 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-50"
                    >
                      {isSyncingCloud ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Cloud className="w-3.5 h-3.5" />
                      )}
                      <span>Sync Local Saves to Cloud</span>
                    </button>
                  )}
                  {!currentUser && (
                    <button
                      type="button"
                      disabled={isSigningIn}
                      onClick={() => void handleGoogleSignIn()}
                      className="md3-btn-outlined px-3 py-1.5 text-xs font-medium text-neutral-200 inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-50"
                    >
                      <LogIn className="w-3.5 h-3.5 text-amber-400" />
                      <span>Connect Google Account (Optional)</span>
                    </button>
                  )}
                </div>
              </div>

              {savedProjects.length === 0 ? (
                <div className="md3-card-elevated p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4 text-xs text-neutral-400">
                  <span>
                    No saved score projects yet. Upload a score PDF above or click <span className="font-mono text-neutral-200">Open .ptra File</span> to import a complete Partitura Project Archive (source PDF, grid layout, MusicXML, MIDI, and text note previews).
                  </span>
                  <button
                    type="button"
                    onClick={() => ptraInputRef.current?.click()}
                    className="md3-btn-outlined px-3.5 py-2 text-xs font-semibold text-neutral-100 inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <FolderOpen className="w-3.5 h-3.5 text-amber-400" />
                    <span>Browse .ptra File</span>
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3.5">
                  {savedProjects.map((proj) => {
                    const isResuming = resumingProjectId === proj.id;
                    const isExportingThisPtra = exportingSavedPtraId === proj.id;
                    const storageLabel =
                      proj.storageSource === 'synced'
                        ? 'Cloud + Browser'
                        : proj.storageSource === 'cloud'
                        ? 'Google Cloud'
                        : 'Browser Only';
                    const storageColor =
                      proj.storageSource === 'synced' || proj.storageSource === 'cloud'
                        ? 'text-emerald-400'
                        : 'text-neutral-400';
                    return (
                      <div
                        key={proj.id}
                        className="md3-card-interactive p-4 flex flex-col justify-between gap-3"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex items-start justify-between gap-2">
                            <h3 className="text-sm font-semibold text-neutral-100 truncate">
                              {proj.title}
                            </h3>
                            <button
                              type="button"
                              title="Delete saved project"
                              onClick={() => void handleDeleteSavedProject(proj.id)}
                              className="p-1 text-neutral-500 hover:text-rose-400 rounded cursor-pointer shrink-0"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                          <p className="text-xs text-neutral-400 truncate">{proj.composer}</p>
                          <div className="text-[11px] font-mono tabular-nums text-neutral-500 pt-1">
                            <span className={storageColor}>{storageLabel}</span> ·{' '}
                            {proj.pageCount} {proj.pageCount === 1 ? 'page' : 'pages'} ·{' '}
                            {proj.transcribedPartsCount}/{proj.partsCount} parts ready ·{' '}
                            {new Date(proj.updatedAt).toLocaleDateString([], {
                              month: 'short',
                              day: 'numeric',
                            })}{' '}
                            {new Date(proj.updatedAt).toLocaleTimeString([], {
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </div>
                        </div>

                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={Boolean(resumingProjectId)}
                            onClick={() => void handleResumeSavedProject(proj.id)}
                            className="md3-btn-outlined flex-1 px-3 py-2 text-xs font-semibold text-neutral-100 inline-flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-50"
                          >
                            {isResuming ? (
                              <>
                                <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                                <span>Reopening...</span>
                              </>
                            ) : (
                              <>
                                <FolderOpen className="w-3.5 h-3.5 text-amber-400" />
                                <span>Resume Project</span>
                              </>
                            )}
                          </button>

                          <button
                            type="button"
                            disabled={Boolean(exportingSavedPtraId)}
                            onClick={() => void handleExportSavedProjectPtra(proj.id)}
                            title={
                              lockPtraToOwner && currentUser
                                ? `Export Owner-Locked .ptra archive for ${currentUser.email}`
                                : 'Export complete .ptra project archive'
                            }
                            className="md3-btn-outlined px-2.5 py-2 text-xs font-medium text-neutral-200 inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                          >
                            {isExportingThisPtra ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                            ) : lockPtraToOwner && currentUser ? (
                              <Lock className="w-3.5 h-3.5 text-amber-400" />
                            ) : (
                              <FolderArchive className="w-3.5 h-3.5 text-amber-400" />
                            )}
                            <span>.ptra</span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Full-Width 6-Step Workflow Strip */}
            <section className="space-y-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-xs font-mono tracking-[0.12em] uppercase text-neutral-400">
                  Six-Step Extraction Pipeline
                </h2>
                <p className="text-xs text-neutral-500">
                  Choose which pages to include in Step 01 — Steps 02–05 are auto-computed on upload.
                </p>
              </div>

              <ol className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3">
                {[
                  {
                    num: '01',
                    title: 'Pre-process',
                    desc: 'Preview every PDF page, skip cover sheets, and select the exact pages you want to put through the pipeline.',
                  },
                  {
                    num: '02',
                    title: 'Identify Parts',
                    desc: 'Maps every instrument name, section, clef, and transposition from the opening music page.',
                  },
                  {
                    num: '03',
                    title: 'Horizontal Staves',
                    desc: 'Places draggable stave dividers across selected pages and syncs system layouts in one click.',
                  },
                  {
                    num: '04',
                    title: 'Barlines & Key',
                    desc: 'Snaps measure dividers and transposes every instrument from a single concert pitch key.',
                  },
                  {
                    num: '05',
                    title: 'Edit Strips',
                    desc: 'Reviews stitched system strips per instrument across your chosen pages before recognition.',
                  },
                  {
                    num: '06',
                    title: 'Transcribe (homr)',
                    desc: 'Runs built-in optical music recognition per system or full part and downloads .musicxml.',
                  },
                ].map((step) => (
                  <li
                    key={step.num}
                    className="md3-card-elevated p-5 flex flex-col justify-between gap-3"
                  >
                    <span className="inline-flex items-center justify-center w-7 h-7 rounded-full bg-neutral-900 border border-neutral-800 font-mono text-xs font-semibold tabular-nums text-amber-400">
                      {step.num}
                    </span>
                    <div className="space-y-1.5">
                      <h3 className="text-sm font-semibold text-neutral-100">{step.title}</h3>
                      <p className="text-xs leading-relaxed text-neutral-400">{step.desc}</p>
                    </div>
                  </li>
                ))}
              </ol>
            </section>
          </div>
        ) : !renderedPage && isAnalyzing ? (
          <div className="max-w-xl mx-auto my-20 border border-neutral-800 bg-neutral-950 rounded-xl p-8 space-y-5">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <p className="text-xs font-mono uppercase tracking-[0.12em] text-amber-400/90">
                  Analyzing Score
                </p>
                <h2 className="font-display text-2xl font-medium text-neutral-100 mt-1 truncate">
                  {currentFile?.name || 'Preparing Orchestral Score'}
                </h2>
              </div>
              <span className="text-sm font-mono tabular-nums text-amber-400 shrink-0 pt-1">
                {progressPct}%
              </span>
            </div>

            <div className="h-1 w-full bg-neutral-900 rounded-full overflow-hidden">
              <div
                className="h-full bg-amber-400 transition-all duration-300"
                style={{ width: `${Math.max(4, Math.min(100, progressPct))}%` }}
              />
            </div>

            <div className="flex items-center gap-2.5 text-xs text-neutral-400">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400 shrink-0" />
              <span>{progressStatus || 'Scanning left half of first music page...'}</span>
            </div>
          </div>
        ) : (
          <>
            {/* ===================================================================== */}
            {/* STAGE 01: PRE-PROCESS — CHOOSE WHICH PAGES TO PUT THROUGH THE PROCESS */}
            {/* ===================================================================== */}
            {activeStage === 'stage0_preprocess' && analysisResult && (
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
                {/* Left Column (8 cols): Interactive Multi-Page Thumbnail Grid & Range Controls */}
                <div className="lg:col-span-8 flex flex-col md3-card-elevated overflow-hidden">
                  <div className="p-4 border-b border-neutral-800 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <h2 className="text-sm font-semibold text-neutral-100">
                          Step 01: Pre-process — Choose Pages to Process
                        </h2>
                        <p className="text-xs text-neutral-400 mt-0.5">
                          Click any page card to include or exclude it from Staves, Barlines, Strips, and homr Transcription.
                        </p>
                      </div>
                      <span className="px-2.5 py-1 text-xs font-mono tabular-nums bg-amber-500/15 text-amber-300 border border-amber-500/30 rounded-md whitespace-nowrap">
                        {sortedIncludedPages.length} of {analysisResult.pageCount} pages selected ({compressPageRanges(sortedIncludedPages)})
                      </span>
                    </div>

                    {/* Quick Presets + Range Selector */}
                    <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => applyIncludedPageRange(primaryMusicPage, analysisResult.pageCount)}
                          className="px-2.5 py-1.5 text-xs font-medium text-neutral-100 bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 rounded-md cursor-pointer transition-colors"
                          title="Select all music pages starting from the detected first music page"
                        >
                          Music Pages ({primaryMusicPage}–{analysisResult.pageCount})
                        </button>
                        <button
                          type="button"
                          onClick={() => applyIncludedPageRange(1, analysisResult.pageCount)}
                          className="px-2.5 py-1.5 text-xs font-medium text-neutral-300 bg-black hover:bg-neutral-900 border border-neutral-800 rounded-md cursor-pointer transition-colors"
                        >
                          Select All (1–{analysisResult.pageCount})
                        </button>
                        <button
                          type="button"
                          onClick={() => applyIncludedPageRange(primaryMusicPage, primaryMusicPage)}
                          className="px-2.5 py-1.5 text-xs font-medium text-neutral-300 bg-black hover:bg-neutral-900 border border-neutral-800 rounded-md cursor-pointer transition-colors"
                        >
                          First Music Page Only (Page {primaryMusicPage})
                        </button>
                      </div>

                      {/* Page Range Form */}
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          const startN = parseInt(rangeStartInput, 10) || 1;
                          const endN = parseInt(rangeEndInput, 10) || analysisResult.pageCount;
                          applyIncludedPageRange(startN, endN);
                        }}
                        className="flex items-center gap-1.5 bg-black border border-neutral-800 rounded-lg px-2.5 py-1"
                      >
                        <span className="text-[11px] font-mono text-neutral-400">Range</span>
                        <input
                          type="number"
                          min={1}
                          max={analysisResult.pageCount}
                          value={rangeStartInput}
                          onChange={(e) => setRangeStartInput(e.target.value)}
                          aria-label="Start page"
                          className="w-12 px-1.5 py-0.5 text-xs font-mono text-center bg-neutral-900 border border-neutral-800 rounded text-neutral-100 focus:outline-none focus:border-amber-400"
                        />
                        <span className="text-xs text-neutral-500">–</span>
                        <input
                          type="number"
                          min={1}
                          max={analysisResult.pageCount}
                          value={rangeEndInput}
                          onChange={(e) => setRangeEndInput(e.target.value)}
                          aria-label="End page"
                          className="w-12 px-1.5 py-0.5 text-xs font-mono text-center bg-neutral-900 border border-neutral-800 rounded text-neutral-100 focus:outline-none focus:border-amber-400"
                        />
                        <button
                          type="submit"
                          className="px-2 py-0.5 text-[11px] font-semibold text-black bg-amber-400 hover:bg-amber-300 rounded cursor-pointer transition-colors"
                        >
                          Apply
                        </button>
                      </form>
                    </div>
                  </div>

                  {/* Thumbnail Grid of All Score Pages */}
                  <div className="p-4 max-h-[700px] overflow-y-auto grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3.5">
                    {Array.from({ length: analysisResult.pageCount }, (_, i) => i + 1).map(
                      (pageNum) => {
                        const isIncluded = sortedIncludedPages.includes(pageNum);
                        const isFocused = focusedPreprocessPage === pageNum;
                        const isIdentifyPage = pageNum === primaryMusicPage;
                        const isSkippedCover = pageNum < primaryMusicPage;
                        const thumbSrc = pageThumbnails[pageNum];

                        return (
                          <div
                            key={`preprocess-page-${pageNum}`}
                            onClick={() => {
                              setFocusedPreprocessPage(pageNum);
                              toggleIncludedPage(pageNum);
                            }}
                            onMouseEnter={() => setFocusedPreprocessPage(pageNum)}
                            className={`group relative rounded-xl border overflow-hidden flex flex-col justify-between transition-all cursor-pointer select-none ${
                              isIncluded
                                ? isFocused
                                  ? 'border-amber-400 bg-neutral-900/90 ring-1 ring-amber-400/50'
                                  : 'border-emerald-500/50 bg-neutral-900/60 hover:border-amber-400/70'
                                : isFocused
                                ? 'border-neutral-600 bg-neutral-950 opacity-85'
                                : 'border-neutral-800/80 bg-neutral-950 opacity-55 hover:opacity-85'
                            }`}
                          >
                            {/* Top Bar inside Page Card */}
                            <div className="px-2.5 py-1.5 border-b border-neutral-800/80 flex items-center justify-between gap-1.5 bg-black/80">
                              <span className="font-mono text-xs font-semibold text-neutral-100">
                                Page {pageNum}
                              </span>
                              <span
                                className={`px-1.5 py-0.5 text-[10px] font-mono font-semibold rounded-xs ${
                                  isIncluded
                                    ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                                    : 'bg-neutral-800 text-neutral-400'
                                }`}
                              >
                                {isIncluded ? 'Included' : 'Excluded'}
                              </span>
                            </div>

                            {/* Page Thumbnail Image */}
                            <div className="relative aspect-[3/4] w-full bg-neutral-950 flex items-center justify-center overflow-hidden p-2">
                              {thumbSrc ? (
                                <img
                                  src={thumbSrc}
                                  alt={`Score Page ${pageNum}`}
                                  referrerPolicy="no-referrer"
                                  className="w-full h-full object-contain bg-white rounded-xs shadow-sm"
                                />
                              ) : (
                                <div className="flex flex-col items-center gap-1.5 text-neutral-500">
                                  <Loader2 className="w-4 h-4 animate-spin text-amber-400" />
                                  <span className="text-[10px] font-mono">Rendering...</span>
                                </div>
                              )}

                              {isIdentifyPage && (
                                <div className="absolute bottom-2 left-2 right-2 px-1.5 py-0.5 bg-amber-400 text-black text-[10px] font-mono font-bold rounded-xs text-center shadow">
                                  Identify Page ({analysisResult.partsCount} staves)
                                </div>
                              )}
                              {!isIdentifyPage && isSkippedCover && (
                                <div className="absolute bottom-2 left-2 right-2 px-1.5 py-0.5 bg-black/85 text-neutral-300 border border-neutral-700 text-[10px] font-mono rounded-xs text-center">
                                  Cover / Preamble
                                </div>
                              )}
                            </div>

                            {/* Footer Action */}
                            <div className="px-2.5 py-1.5 border-t border-neutral-800/80 bg-black/60 flex items-center justify-between text-[11px]">
                              <span className="text-neutral-400 font-mono">
                                {isIncluded
                                  ? `Queue #${sortedIncludedPages.indexOf(pageNum) + 1}`
                                  : 'Skipped'}
                              </span>
                              <span
                                className={`font-medium ${
                                  isIncluded
                                    ? 'text-emerald-300 group-hover:text-amber-300'
                                    : 'text-neutral-400 group-hover:text-neutral-200'
                                }`}
                              >
                                {isIncluded ? 'Click to exclude' : 'Click to include'}
                              </span>
                            </div>
                          </div>
                        );
                      }
                    )}
                  </div>
                </div>

                {/* Right Column (4 cols): Focused Page Inspector & Pipeline Queue Summary */}
                <div className="lg:col-span-4 flex flex-col border border-neutral-800 bg-neutral-950 rounded-xl overflow-hidden">
                  <div className="p-4 border-b border-neutral-800 flex items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-semibold text-neutral-100">
                        Page {focusedPreprocessPage} Inspector
                      </h3>
                      <p className="text-xs text-neutral-400">
                        {sortedIncludedPages.includes(focusedPreprocessPage)
                          ? `Included in process (${
                              sortedIncludedPages.indexOf(focusedPreprocessPage) + 1
                            } of ${sortedIncludedPages.length})`
                          : 'Currently excluded from processing'}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => toggleIncludedPage(focusedPreprocessPage)}
                      className={`px-3 py-1.5 text-xs font-semibold rounded-lg cursor-pointer transition-colors ${
                        sortedIncludedPages.includes(focusedPreprocessPage)
                          ? 'bg-neutral-800 hover:bg-rose-500/20 text-neutral-200 hover:text-rose-200 border border-neutral-700'
                          : 'bg-emerald-400 hover:bg-emerald-300 text-black'
                      }`}
                    >
                      {sortedIncludedPages.includes(focusedPreprocessPage)
                        ? `Exclude Page ${focusedPreprocessPage}`
                        : `Include Page ${focusedPreprocessPage}`}
                    </button>
                  </div>

                  {/* Large Preview of Focused Page */}
                  <div className="p-4 bg-black/80 flex flex-col items-center justify-center border-b border-neutral-800">
                    {pageThumbnails[focusedPreprocessPage] ? (
                      <img
                        src={pageThumbnails[focusedPreprocessPage]}
                        alt={`Large preview of Page ${focusedPreprocessPage}`}
                        referrerPolicy="no-referrer"
                        className="max-h-[380px] w-auto object-contain bg-white rounded shadow-lg"
                      />
                    ) : (
                      <div className="h-[280px] flex items-center justify-center text-xs text-neutral-500 font-mono">
                        Rendering page preview...
                      </div>
                    )}
                  </div>

                  {/* Re-identify Instruments on Focused Page + Proceed CTA */}
                  <div className="p-4 space-y-3">
                    <div className="bg-black border border-neutral-800 rounded-lg p-3 space-y-2">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="text-neutral-400">Instrument Identification Page</span>
                        <span className="font-mono font-semibold text-amber-300">
                          Page {primaryMusicPage} ({analysisResult.partsCount} staves)
                        </span>
                      </div>
                      {focusedPreprocessPage !== primaryMusicPage && (
                        <button
                          type="button"
                          disabled={isReidentifyingPage}
                          onClick={() => void handleReidentifyPartsOnPage(focusedPreprocessPage)}
                          className="w-full px-3 py-1.5 text-xs font-medium text-amber-200 bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 rounded-md flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                        >
                          {isReidentifyingPage ? (
                            <>
                              <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                              <span>Scanning Page {focusedPreprocessPage} for Instruments...</span>
                            </>
                          ) : (
                            <>
                              <RotateCcw className="w-3.5 h-3.5 text-amber-400" />
                              <span>Use Page {focusedPreprocessPage} to Identify Instruments</span>
                            </>
                          )}
                        </button>
                      )}
                    </div>

                    <div className="bg-black border border-neutral-800 rounded-lg p-3 space-y-1.5">
                      <div className="text-xs font-semibold text-neutral-200">
                        Active Processing Queue ({sortedIncludedPages.length}{' '}
                        {sortedIncludedPages.length === 1 ? 'Page' : 'Pages'})
                      </div>
                      <p className="text-xs font-mono text-emerald-300 break-words">
                        Pages: {compressPageRanges(sortedIncludedPages)}
                      </p>
                      <p className="text-[11px] text-neutral-400 leading-relaxed">
                        Only these selected pages will be loaded in Staves, Barlines, Strips, and homr MusicXML transcription.
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={() => setActiveStage('stage1_identify')}
                      className="w-full px-4 py-2.5 text-xs font-semibold text-black bg-amber-400 hover:bg-amber-300 rounded-lg transition-colors flex items-center justify-center gap-2 cursor-pointer"
                    >
                      <span>
                        Continue with {sortedIncludedPages.length}{' '}
                        {sortedIncludedPages.length === 1 ? 'Selected Page' : 'Selected Pages'} → 02. Identify
                      </span>
                      <ArrowRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* ===================================================================== */}
            {/* STAGE 2 (02): AI INSTRUMENT PART IDENTIFICATION                       */}
            {/* ===================================================================== */}
            {activeStage === 'stage1_identify' && (
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
                {/* Left Column (5 cols): Identified Instrument Staves */}
                <div className="lg:col-span-5 flex flex-col border border-neutral-800 bg-neutral-950 rounded-xl overflow-hidden">
                  <div className="p-4 border-b border-neutral-800 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="text-sm font-semibold text-neutral-100">
                        Step 02: Identified Instrument Parts
                      </h2>
                      <span className="text-xs text-neutral-400 font-mono tabular-nums">
                        Showing {filteredParts.length} of {analysisResult?.partsCount || 0} staves
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-1 p-1 bg-black border border-neutral-800 rounded-lg">
                      {(['All', 'Woodwinds', 'Brass', 'Percussion', 'Strings', 'Keyboards'] as SectionFilter[]).map(
                        (sec) => {
                          const count = sectionCounts[sec] || 0;
                          if (sec !== 'All' && count === 0) return null;
                          const active = sectionFilter === sec;
                          return (
                            <button
                              key={sec}
                              type="button"
                              onClick={() => setSectionFilter(sec)}
                              className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                                active
                                  ? 'bg-neutral-800 text-neutral-100 shadow-xs'
                                  : 'text-neutral-400 hover:text-neutral-200'
                              }`}
                            >
                              {sec} ({count})
                            </button>
                          );
                        }
                      )}
                    </div>

                    <div className="relative">
                      <Search className="w-3.5 h-3.5 text-neutral-500 absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="Filter by instrument name, abbreviation, clef, or transposition..."
                        className="w-full pl-8 pr-3 py-1.5 text-xs bg-black border border-neutral-800 rounded-lg text-neutral-200 placeholder:text-neutral-500 focus:outline-none focus:border-amber-400"
                      />
                    </div>
                  </div>

                  {activePart && (
                    <div className="px-4 py-2.5 border-b border-neutral-800 bg-black/90">
                      <div className="text-xs font-semibold text-neutral-100 truncate">
                        Stave #{String(activePart.staveIndex).padStart(2, '0')} · {activePart.name} ({activePart.shortName})
                      </div>
                      <div className="text-[11px] text-neutral-400 font-mono tabular-nums truncate">
                        {activePart.section} · {activePart.clef} clef · {activePart.transposition} · Box [{activePart.box_2d.join(', ')}]
                      </div>
                    </div>
                  )}

                  <div className="max-h-[420px] lg:max-h-[680px] overflow-x-auto overflow-y-auto divide-y divide-neutral-800/60">
                    {filteredParts.length > 0 ? (
                      <table className="w-full min-w-[460px] text-left border-collapse">
                        <thead className="sticky top-0 bg-black/95 backdrop-blur-xs z-10 border-b border-neutral-800 text-[11px] font-medium text-neutral-400">
                          <tr>
                            <th className="py-2 pl-4 pr-2 w-12 font-mono">Stave</th>
                            <th className="py-2 px-2">Instrument Name</th>
                            <th className="py-2 px-2">Abbr.</th>
                            <th className="py-2 px-2">Section · Clef</th>
                            <th className="py-2 pl-2 pr-4">Transposition</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-neutral-800/50 text-xs">
                          {filteredParts.map((part) => {
                            const isSelected = selectedPartIndex === part.staveIndex;
                            const isHovered = hoveredPartIndex === part.staveIndex;
                            const secStyle = SECTION_COLORS[part.section] || SECTION_COLORS.Other;

                            return (
                              <tr
                                key={part.staveIndex}
                                ref={(el) => {
                                  partRowRefs.current[part.staveIndex] = el;
                                }}
                                onMouseEnter={() => setHoveredPartIndex(part.staveIndex)}
                                onMouseLeave={() => setHoveredPartIndex(null)}
                                onClick={() =>
                                  setSelectedPartIndex((prev) =>
                                    prev === part.staveIndex ? null : part.staveIndex
                                  )
                                }
                                className={`transition-colors cursor-pointer ${
                                  isSelected
                                    ? 'bg-amber-500/15'
                                    : isHovered
                                    ? 'bg-neutral-800/70'
                                    : 'hover:bg-neutral-800/40'
                                }`}
                              >
                                <td className="py-2.5 pl-4 pr-2 font-mono tabular-nums text-neutral-400">
                                  #{String(part.staveIndex).padStart(2, '0')}
                                </td>
                                <td className="py-2.5 px-2 font-medium text-neutral-100">
                                  {part.name}
                                </td>
                                <td className="py-2.5 px-2 font-mono text-neutral-300">
                                  {part.shortName}
                                </td>
                                <td className="py-2.5 px-2">
                                  <span className={`font-medium ${secStyle.text}`}>{part.section}</span>
                                  <span className="text-neutral-600 mx-1">·</span>
                                  <span className="text-neutral-400 capitalize">{part.clef}</span>
                                </td>
                                <td
                                  className="py-2 pl-2 pr-4 font-mono text-[11px] text-neutral-300 whitespace-nowrap"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <div className="flex items-center gap-1.5">
                                    <select
                                      value={part.transposition}
                                      onChange={(e) =>
                                        handleUpdatePartTransposition(part.staveIndex, e.target.value)
                                      }
                                      aria-label={`Transposition for ${part.name}`}
                                      className="bg-black/80 hover:bg-neutral-900 border border-neutral-800 hover:border-neutral-600 focus:border-amber-400 rounded-md px-1.5 py-0.5 text-[11px] font-mono text-neutral-200 focus:outline-none cursor-pointer"
                                    >
                                      {!TRANSPOSITION_OPTIONS.includes(part.transposition) && (
                                        <option value={part.transposition}>{part.transposition}</option>
                                      )}
                                      {TRANSPOSITION_OPTIONS.map((opt) => (
                                        <option key={opt} value={opt}>
                                          {opt}
                                        </option>
                                      ))}
                                    </select>
                                    {getInstrumentTranspositionInfo(part).isUnpitched && (
                                      <select
                                        value={part.percussionPreset || inferPercussionPresetId(part)}
                                        onChange={(e) =>
                                          handleUpdatePartPercussionPreset(
                                            part.staveIndex,
                                            e.target.value
                                          )
                                        }
                                        aria-label={`MuseScore Percussion Readout for ${part.name}`}
                                        title="MuseScore 5-line unpitched percussion readout preset"
                                        className="bg-black/80 hover:bg-neutral-900 border border-amber-500/40 hover:border-amber-400 focus:border-amber-400 rounded-md px-1.5 py-0.5 text-[11px] font-mono text-amber-200 focus:outline-none cursor-pointer"
                                      >
                                        {PERCUSSION_PRESETS.map((preset) => (
                                          <option key={preset.id} value={preset.id}>
                                            {preset.label}
                                          </option>
                                        ))}
                                      </select>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    ) : (
                      <div className="p-8 text-center">
                        <p className="text-sm text-neutral-400">
                          {isAnalyzing
                            ? 'AI model is scanning the left half of the score page...'
                            : 'No matching instrument staves for the current filter.'}
                        </p>
                      </div>
                    )}
                  </div>
                </div>

                {/* Right Column (7 cols): Stage 1 Score Page Verification Canvas */}
                <div className="lg:col-span-7 flex flex-col border border-neutral-800 bg-neutral-950 rounded-xl overflow-hidden">
                  <div className="px-4 py-3 border-b border-neutral-800 flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-semibold text-neutral-200">
                        First Music Page {renderedPage ? `(Page ${renderedPage.pageNumber} of ${renderedPage.pageCount})` : ''}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <div className="flex items-center gap-1 p-1 bg-black border border-neutral-800 rounded-lg">
                        <button
                          type="button"
                          onClick={() => setOverlayMode('labels')}
                          className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                            overlayMode === 'labels'
                              ? 'bg-neutral-800 text-neutral-100'
                              : 'text-neutral-400 hover:text-neutral-200'
                          }`}
                        >
                          Label Boxes
                        </button>
                        <button
                          type="button"
                          onClick={() => setOverlayMode('ribbons')}
                          className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                            overlayMode === 'ribbons'
                              ? 'bg-neutral-800 text-neutral-100'
                              : 'text-neutral-400 hover:text-neutral-200'
                          }`}
                        >
                          Full Stave Ribbons
                        </button>
                        <button
                          type="button"
                          onClick={() => setOverlayMode('none')}
                          className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                            overlayMode === 'none'
                              ? 'bg-neutral-800 text-neutral-100'
                              : 'text-neutral-400 hover:text-neutral-200'
                          }`}
                        >
                          Clean Score
                        </button>
                      </div>

                      <div className="flex items-center gap-1 bg-black border border-neutral-800 rounded-lg px-1.5 py-1">
                        <button
                          type="button"
                          onClick={() => setZoomLevel((z) => Math.max(0.5, +(z - 0.15).toFixed(2)))}
                          className="p-0.5 text-neutral-400 hover:text-neutral-100 cursor-pointer"
                          title="Zoom Out"
                        >
                          <ZoomOut className="w-3.5 h-3.5" />
                        </button>
                        <span className="text-xs font-mono tabular-nums text-neutral-300 px-1.5">
                          {Math.round(zoomLevel * 100)}%
                        </span>
                        <button
                          type="button"
                          onClick={() => setZoomLevel((z) => Math.min(2.0, +(z + 0.15).toFixed(2)))}
                          className="p-0.5 text-neutral-400 hover:text-neutral-100 cursor-pointer"
                          title="Zoom In"
                        >
                          <ZoomIn className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="p-2.5 sm:p-4 lg:p-6 bg-black/80 overflow-auto max-h-[560px] lg:max-h-[760px] flex justify-start lg:justify-center items-start">
                    {renderedPage?.fullPageImage && (
                      <div
                        className="relative bg-white shadow-xl select-none transition-transform duration-150 origin-top shrink-0"
                        style={{
                          width: `${Math.round(820 * zoomLevel)}px`,
                        }}
                      >
                        <img
                          src={renderedPage.fullPageImage}
                          alt={`Orchestral Score Page ${renderedPage.pageNumber}`}
                          referrerPolicy="no-referrer"
                          className="w-full h-auto block"
                        />

                        {overlayMode !== 'none' &&
                          analysisResult &&
                          analysisResult.parts.map((part) => {
                            const [ymin, xmin, ymax, xmax] = part.box_2d;
                            const isSelected = selectedPartIndex === part.staveIndex;
                            const isHovered = hoveredPartIndex === part.staveIndex;
                            const isActive = isSelected || isHovered;
                            const isFilteredOut =
                              sectionFilter !== 'All' && part.section !== sectionFilter;
                            if (isFilteredOut) return null;

                            const secStyle = SECTION_COLORS[part.section] || SECTION_COLORS.Other;
                            const staveYMin = part.staveBand ? part.staveBand[0] : ymin - 3;
                            const staveYMax = part.staveBand ? part.staveBand[1] : ymax + 3;

                            return (
                              <React.Fragment key={part.staveIndex}>
                                {(overlayMode === 'ribbons' || isActive) && (
                                  <div
                                    onMouseEnter={() => setHoveredPartIndex(part.staveIndex)}
                                    onMouseLeave={() => setHoveredPartIndex(null)}
                                    onClick={() => {
                                      setSelectedPartIndex(part.staveIndex);
                                      partRowRefs.current[part.staveIndex]?.scrollIntoView({
                                        behavior: 'smooth',
                                        block: 'nearest',
                                      });
                                    }}
                                    style={{
                                      top: `${(staveYMin / 1000) * 100}%`,
                                      left: `${(Math.max(40, xmin - 4) / 1000) * 100}%`,
                                      height: `${(Math.max(12, staveYMax - staveYMin) / 1000) * 100}%`,
                                      width: `${((935 - Math.max(40, xmin - 4)) / 1000) * 100}%`,
                                    }}
                                    className={`absolute cursor-pointer transition-opacity ${
                                      isActive
                                        ? 'bg-amber-400/25 border-y border-amber-500'
                                        : `${secStyle.ribbonBg} border-y border-neutral-900/15 hover:bg-amber-400/20`
                                    }`}
                                  />
                                )}

                                <div
                                  onMouseEnter={() => setHoveredPartIndex(part.staveIndex)}
                                  onMouseLeave={() => setHoveredPartIndex(null)}
                                  onClick={() => {
                                    setSelectedPartIndex(part.staveIndex);
                                    partRowRefs.current[part.staveIndex]?.scrollIntoView({
                                      behavior: 'smooth',
                                      block: 'nearest',
                                    });
                                  }}
                                  style={{
                                    top: `${(Math.max(0, ymin - 2) / 1000) * 100}%`,
                                    left: `${(Math.max(0, xmin - 3) / 1000) * 100}%`,
                                    height: `${(Math.max(11, ymax - ymin + 4) / 1000) * 100}%`,
                                    width: `${(Math.max(24, xmax - xmin + 6) / 1000) * 100}%`,
                                  }}
                                  className={`absolute rounded-[2px] cursor-pointer transition-all ${
                                    isActive
                                      ? 'border-2 border-amber-500 bg-amber-400/25 z-20'
                                      : `border ${secStyle.border} ${secStyle.bg} z-10`
                                  }`}
                                >
                                  <span
                                    style={{
                                      right: 'calc(100% + 4px)',
                                      top: '50%',
                                      transform: 'translateY(-50%)',
                                      backgroundColor: isActive ? '#f59e0b' : '#0a0a0a',
                                      color: isActive ? '#000000' : secStyle.accentHex,
                                    }}
                                    className="absolute px-1 py-0.2 text-[9px] leading-tight font-mono font-semibold rounded-xs whitespace-nowrap pointer-events-none shadow-xs"
                                  >
                                    #{part.staveIndex} {part.shortName}
                                  </span>

                                  {isActive && (
                                    <div
                                      style={{
                                        left: 'calc(100% + 8px)',
                                        top: '50%',
                                        transform: 'translateY(-50%)',
                                      }}
                                      className="absolute z-30 bg-black text-neutral-100 border border-amber-400/80 rounded-md px-2.5 py-1.5 shadow-lg whitespace-nowrap pointer-events-none"
                                    >
                                      <div className="text-[11px] font-semibold text-amber-300">
                                        Stave #{part.staveIndex} · {part.name}
                                      </div>
                                      <div className="text-[10px] text-neutral-300 font-mono">
                                        {part.section} · {part.clef} clef · {part.transposition}
                                      </div>
                                    </div>
                                  )}
                                </div>
                              </React.Fragment>
                            );
                          })}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* ===================================================================== */}
            {/* ===================================================================== */}
            {/* STAGE 2: PARTIFI HORIZONTAL STAVE DIVIDERS                            */}
            {/* ===================================================================== */}
            {activeStage === 'stage2_horizontal' && currentStage2Layout && (
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
                {/* Left Column (4 cols): Horizontal Stave Slices List */}
                <div className="lg:col-span-4 flex flex-col border border-neutral-800 bg-neutral-950 rounded-xl overflow-hidden">
                  <div className="p-4 border-b border-neutral-800 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="text-sm font-semibold text-neutral-100 flex items-center gap-2">
                        <GripHorizontal className="w-4 h-4 text-amber-400" />
                        <span>Page {stage2PageNum} Horizontal Staves</span>
                      </h2>
                      <span className="text-xs font-mono tabular-nums text-neutral-400">
                        {currentStage2Layout.dividers.length - 1} Staves Sliced
                      </span>
                    </div>

                    <p className="text-xs text-neutral-400">
                      Drag horizontal cut-lines up/down on the score page to define stave slice boundaries, then assign instrument parts below. Once satisfied, proceed to vertical barline dividers.
                    </p>
                  </div>

                  <div className="max-h-[680px] overflow-y-auto divide-y divide-neutral-800/60">
                    {Array.from(
                      { length: currentStage2Layout.dividers.length - 1 },
                      (_, sIdx) => sIdx
                    ).map((sIdx) => {
                      const topY = currentStage2Layout.dividers[sIdx];
                      const botY = currentStage2Layout.dividers[sIdx + 1];
                      const assignedPartId = currentStage2Layout.slicePartIds[sIdx] ?? 0;
                      const assignedPart = partsById.get(assignedPartId);
                      const secStyle = assignedPart
                        ? SECTION_COLORS[assignedPart.section] || SECTION_COLORS.Other
                        : SECTION_COLORS.Other;
                      const isSliceHovered = hoveredSliceIdx === sIdx;

                      return (
                        <div
                          key={sIdx}
                          ref={(el) => {
                            sliceRowRefs.current[sIdx] = el;
                          }}
                          onMouseEnter={() => setHoveredSliceIdx(sIdx)}
                          onMouseLeave={() => setHoveredSliceIdx(null)}
                          className={`p-3 transition-colors ${
                            isSliceHovered ? 'bg-neutral-800/80' : 'hover:bg-neutral-800/40'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2 mb-1.5">
                            <span className="text-xs font-mono tabular-nums text-neutral-400">
                              Slice #{String(sIdx + 1).padStart(2, '0')} · Y [{topY} → {botY}]
                            </span>
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => splitSliceAtMidpoint(sIdx)}
                                title="Split this slice in half with a new horizontal divider"
                                className="px-2 py-0.5 text-[11px] font-medium text-neutral-300 bg-neutral-800 hover:bg-neutral-700 rounded-xs flex items-center gap-1 cursor-pointer"
                              >
                                <Plus className="w-3 h-3 text-sky-400" />
                                <span>Split</span>
                              </button>
                              {currentStage2Layout.dividers.length > 2 && (
                                <button
                                  type="button"
                                  onClick={() => deleteDividerLine(sIdx + 1)}
                                  title="Merge with slice below by removing bottom divider"
                                  className="p-1 text-neutral-400 hover:text-rose-300 hover:bg-rose-500/10 rounded-xs cursor-pointer"
                                >
                                  <Trash2 className="w-3 h-3" />
                                </button>
                              )}
                            </div>
                          </div>

                          <div className="flex items-center gap-2">
                            <select
                              value={assignedPartId}
                              onChange={(e) =>
                                updateSlicePartAssignment(sIdx, parseInt(e.target.value, 10))
                              }
                              className="w-full text-xs bg-black border border-neutral-800 rounded-md px-2.5 py-1.5 text-neutral-100 focus:outline-none focus:border-amber-400 cursor-pointer"
                            >
                              <option value={0}>— Unassigned / System Gap —</option>
                              {analysisResult?.parts.map((p) => (
                                <option key={p.staveIndex} value={p.staveIndex}>
                                  #{String(p.staveIndex).padStart(2, '0')} {p.name} ({p.shortName})
                                </option>
                              ))}
                            </select>
                            {assignedPart && (
                              <span
                                className={`text-[11px] font-medium whitespace-nowrap shrink-0 ${secStyle.text}`}
                              >
                                {assignedPart.shortName}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Right Column (8 cols): Score Page Canvas with Draggable Horizontal Dividers */}
                <div className="lg:col-span-8 flex flex-col border border-neutral-800 bg-neutral-950 rounded-xl overflow-hidden">
                  {/* Toolbar */}
                  <div className="px-4 py-3 border-b border-neutral-800 flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2">
                      {pdfSession && sortedIncludedPages.length > 1 && (
                        <div className="flex items-center gap-1 bg-black border border-neutral-800 rounded-lg p-0.5">
                          <button
                            type="button"
                            disabled={
                              sortedIncludedPages.indexOf(stage2PageNum) <= 0 || isLoadingStage2Page
                            }
                            onClick={() => {
                              const currIdx = sortedIncludedPages.indexOf(stage2PageNum);
                              if (currIdx > 0) {
                                loadStage2Page(sortedIncludedPages[currIdx - 1]);
                              }
                            }}
                            className="p-1 text-neutral-400 hover:text-neutral-100 disabled:opacity-35 cursor-pointer"
                            title="Previous Selected Page"
                          >
                            <ChevronLeft className="w-4 h-4" />
                          </button>
                          <select
                            value={stage2PageNum}
                            disabled={isLoadingStage2Page}
                            onChange={(e) => loadStage2Page(parseInt(e.target.value, 10))}
                            className="bg-transparent text-xs font-mono tabular-nums text-neutral-200 px-1.5 py-0.5 focus:outline-none cursor-pointer"
                          >
                            {sortedIncludedPages.map((pNum, idx) => (
                              <option
                                key={pNum}
                                value={pNum}
                                className="bg-neutral-950 text-neutral-100"
                              >
                                Page {pNum} ({idx + 1} of {sortedIncludedPages.length} selected)
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            disabled={
                              sortedIncludedPages.indexOf(stage2PageNum) < 0 ||
                              sortedIncludedPages.indexOf(stage2PageNum) >=
                                sortedIncludedPages.length - 1 ||
                              isLoadingStage2Page
                            }
                            onClick={() => {
                              const currIdx = sortedIncludedPages.indexOf(stage2PageNum);
                              if (currIdx >= 0 && currIdx < sortedIncludedPages.length - 1) {
                                loadStage2Page(sortedIncludedPages[currIdx + 1]);
                              }
                            }}
                            className="p-1 text-neutral-400 hover:text-neutral-100 disabled:opacity-35 cursor-pointer"
                            title="Next Selected Page"
                          >
                            <ChevronRight className="w-4 h-4" />
                          </button>
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={addNewDividerLine}
                        className="px-2.5 py-1 text-xs font-medium text-neutral-200 bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 rounded-md flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                        title="Add a new horizontal stave divider"
                      >
                        <Plus className="w-3.5 h-3.5 text-sky-400" />
                        <span>Add H-Stave</span>
                      </button>

                      <button
                        type="button"
                        disabled={isAutoDetectingGaps || isLoadingStage2Page}
                        onClick={() => handleAutoDetectGapsOnCurrentPage()}
                        className="px-2.5 py-1 text-xs font-medium text-neutral-300 bg-black hover:bg-neutral-800 border border-neutral-800 rounded-md flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                        title="Re-run automatic stave detection on this page"
                      >
                        <RotateCcw
                          className={`w-3.5 h-3.5 ${
                            isAutoDetectingGaps ? 'animate-spin text-amber-400' : ''
                          }`}
                        />
                        <span>
                          {isAutoDetectingGaps ? 'Detecting Staves...' : 'Re-detect Staves'}
                        </span>
                      </button>

                      {pdfSession && sortedIncludedPages.length > 1 && (
                        <button
                          type="button"
                          onClick={syncCurrentDividersToAllPages}
                          className="px-2.5 py-1 text-xs font-medium text-amber-300 bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/30 rounded-md flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                          title="Copy this page's horizontal stave dividers to all selected pages"
                        >
                          <CopyCheck className="w-3.5 h-3.5" />
                          <span>Sync Staves to {sortedIncludedPages.length} Pages</span>
                        </button>
                      )}

                      <div className="flex items-center gap-1 bg-black border border-neutral-800 rounded-lg px-1.5 py-1">
                        <button
                          type="button"
                          onClick={() =>
                            setZoomLevel((z) => Math.max(0.5, +(z - 0.15).toFixed(2)))
                          }
                          className="p-0.5 text-neutral-400 hover:text-neutral-100 cursor-pointer"
                          title="Zoom Out"
                        >
                          <ZoomOut className="w-3.5 h-3.5" />
                        </button>
                        <span className="text-xs font-mono tabular-nums text-neutral-300 px-1.5">
                          {Math.round(zoomLevel * 100)}%
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setZoomLevel((z) => Math.min(2.0, +(z + 0.15).toFixed(2)))
                          }
                          className="p-0.5 text-neutral-400 hover:text-neutral-100 cursor-pointer"
                          title="Zoom In"
                        >
                          <ZoomIn className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Score Page Canvas with Draggable Horizontal Dividers */}
                  <div className="p-2.5 sm:p-4 lg:p-6 bg-black/80 overflow-auto max-h-[560px] lg:max-h-[760px] flex justify-start lg:justify-center items-start">
                    {stage2PageData?.fullPageImage && (
                      <div
                        ref={stage2CanvasRef}
                        className="relative bg-white shadow-xl select-none origin-top shrink-0"
                        style={{
                          width: `${Math.round(820 * zoomLevel)}px`,
                        }}
                      >
                        <img
                          src={stage2PageData.fullPageImage}
                          alt={`Score Page ${stage2PageNum}`}
                          referrerPolicy="no-referrer"
                          className="w-full h-auto block pointer-events-none"
                        />

                        {/* Stave Slice Bands Between Adjacent Horizontal Dividers */}
                        {Array.from(
                          { length: currentStage2Layout.dividers.length - 1 },
                          (_, sIdx) => sIdx
                        ).map((sIdx) => {
                          const topY = currentStage2Layout.dividers[sIdx];
                          const botY = currentStage2Layout.dividers[sIdx + 1];
                          const assignedPartId =
                            currentStage2Layout.slicePartIds[sIdx] ?? 0;
                          const assignedPart = partsById.get(assignedPartId);
                          const secStyle = assignedPart
                            ? SECTION_COLORS[assignedPart.section] || SECTION_COLORS.Other
                            : SECTION_COLORS.Other;
                          const isHovered =
                            hoveredSliceIdx === sIdx ||
                            draggingDividerIdx === sIdx ||
                            draggingDividerIdx === sIdx + 1;

                          return (
                            <div
                              key={`slice-${sIdx}`}
                              onMouseEnter={() => setHoveredSliceIdx(sIdx)}
                              onMouseLeave={() => setHoveredSliceIdx(null)}
                              onClick={() => {
                                sliceRowRefs.current[sIdx]?.scrollIntoView({
                                  behavior: 'smooth',
                                  block: 'nearest',
                                });
                              }}
                              style={{
                                top: `${(topY / 1000) * 100}%`,
                                height: `${((botY - topY) / 1000) * 100}%`,
                                left: 0,
                                right: 0,
                              }}
                              className={`absolute transition-colors cursor-pointer ${
                                isHovered
                                  ? 'bg-amber-400/20'
                                  : assignedPart
                                  ? sIdx % 2 === 0
                                    ? secStyle.ribbonBg
                                    : 'bg-neutral-900/5'
                                  : 'bg-neutral-500/10'
                              }`}
                            >
                              <div
                                style={{
                                  top: '50%',
                                  left: '6px',
                                  transform: 'translateY(-50%)',
                                  backgroundColor: isHovered ? '#f59e0b' : '#0a0a0a',
                                  color: isHovered ? '#000000' : secStyle.accentHex,
                                }}
                                className="absolute px-1.5 py-0.5 text-[9px] leading-none font-mono font-semibold rounded-xs shadow-xs whitespace-nowrap pointer-events-none"
                              >
                                {assignedPart
                                  ? `#${String(assignedPart.staveIndex).padStart(2, '0')} ${assignedPart.shortName}`
                                  : `Slice #${sIdx + 1}`}
                              </div>
                            </div>
                          );
                        })}

                        {/* Interactive Horizontal Divider Cut-Lines */}
                        {currentStage2Layout.dividers.map((yVal, dIdx) => {
                          const isDragging = draggingDividerIdx === dIdx;
                          const isHovered = hoveredDividerIdx === dIdx;
                          const isActive = isDragging || isHovered;

                          return (
                            <div
                              key={`divider-${dIdx}`}
                              onMouseEnter={() => setHoveredDividerIdx(dIdx)}
                              onMouseLeave={() => setHoveredDividerIdx(null)}
                              onPointerDown={(e) => {
                                e.stopPropagation();
                                setDraggingDividerIdx(dIdx);
                              }}
                              style={{
                                top: `${(yVal / 1000) * 100}%`,
                                left: 0,
                                right: 0,
                                transform: 'translateY(-50%)',
                              }}
                              className="absolute h-6 lg:h-3.5 flex items-center cursor-ns-resize z-20 group touch-none"
                            >
                              <div
                                className={`w-full transition-all ${
                                  isActive
                                    ? 'border-t-2 border-amber-500 shadow-sm'
                                    : 'border-t border-dashed border-sky-600/85 group-hover:border-amber-500'
                                }`}
                              />
                              <div
                                className={`absolute right-1.5 px-1.5 py-0.5 rounded-xs font-mono text-[9px] leading-none flex items-center gap-1 shadow-sm transition-colors ${
                                  isActive
                                    ? 'bg-amber-400 text-black font-semibold'
                                    : 'bg-neutral-950 text-sky-300 group-hover:bg-amber-400 group-hover:text-black'
                                }`}
                              >
                                <GripHorizontal className="w-2.5 h-2.5 shrink-0" />
                                <span>Y:{yVal}</span>
                                {currentStage2Layout.dividers.length > 2 && (
                                  <button
                                    type="button"
                                    onPointerDown={(e) => e.stopPropagation()}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      deleteDividerLine(dIdx);
                                    }}
                                    title="Delete this horizontal divider"
                                    className="ml-0.5 hover:text-rose-600 cursor-pointer"
                                  >
                                    ×
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

{/* ===================================================================== */}
            {/* STAGE 3: PARTIFI VERTICAL BARLINE DIVIDERS (ON SAME SCORE PDF)        */}
            {/* ===================================================================== */}
            {activeStage === 'stage2_vertical' && currentStage2Layout && (
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
                {/* Left Column (4 cols): Vertical Measure Columns List */}
                <div className="lg:col-span-4 flex flex-col border border-neutral-800 bg-neutral-950 rounded-xl overflow-hidden">
                  <div className="p-4 border-b border-neutral-800 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="text-sm font-semibold text-neutral-100 flex items-center gap-2">
                        <GripVertical className="w-4 h-4 text-emerald-400" />
                        <span>Page {stage2PageNum} Vertical Barline Dividers</span>
                      </h2>
                      <span className="text-xs font-mono tabular-nums text-neutral-400">
                        {Math.max(0, currentStage2Layout.verticalDividers.length - 1)} Measures Grid
                      </span>
                    </div>

                    <p className="text-xs text-neutral-400">
                      All barlines align vertically across the score page! Drag vertical lines left/right so M.1 Start sits right after the Clef &amp; Key Signature. All staves configured in Step 2 are visible in the background for visual alignment.
                    </p>
                  </div>

                  <div className="max-h-[680px] overflow-y-auto divide-y divide-neutral-800/60">
                    {/* Clef / Key Signature Header Column Info & Snap Action */}
                    {currentStage2Layout.verticalDividers.length > 0 && (
                      <div className="p-3 bg-black/70 space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-mono font-semibold text-amber-300">
                            Clef / Key / Time Header
                          </span>
                          <span className="text-[11px] font-mono tabular-nums text-neutral-400">
                            X [{currentStage2Layout.systemLeftX} →{' '}
                            {currentStage2Layout.verticalDividers[0]}]
                          </span>
                        </div>
                        <div className="text-[11px] text-neutral-400 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                          <span>Divider #0 (M.1 Start)</span>
                          <span aria-hidden="true">·</span>
                          <span>AI reads 1 Concert Key &amp; transposes</span>
                          {currentStage2Layout.hasEnsembleTimeSignature && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="text-amber-300/90">Time Sig. included</span>
                            </>
                          )}
                        </div>

                        {/* Single Concert Pitch Key Signature Selector (derives all transposing instruments instantly) */}
                        <div className="flex items-center justify-between gap-2 pt-1">
                          <label
                            htmlFor="concert-key-select"
                            className="text-[11px] font-medium text-neutral-300 whitespace-nowrap"
                          >
                            Concert Key
                          </label>
                          <select
                            id="concert-key-select"
                            value={currentStage2Layout.concertFifths ?? scoreConcertFifths}
                            onChange={(e) =>
                              handleChangeConcertKeyOnCurrentPage(parseInt(e.target.value, 10))
                            }
                            className="flex-1 max-w-[175px] bg-black border border-neutral-700 rounded-md px-2 py-1 text-[11px] font-mono tabular-nums text-amber-200 focus:outline-none focus:border-amber-400 cursor-pointer"
                          >
                            {CONCERT_KEY_OPTIONS.map((opt) => (
                              <option
                                key={`ck-${opt.fifths}`}
                                value={opt.fifths}
                                className="bg-neutral-950 text-neutral-100"
                              >
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div className="flex items-center justify-between gap-2 pt-0.5">
                          <button
                            type="button"
                            disabled={isSnappingClefKey || isAutoDetectingGaps || isLoadingStage2Page}
                            onClick={handleSnapClefKeyHeaderOnCurrentPage}
                            className="px-2.5 py-1 text-[11px] font-semibold text-black bg-amber-400 hover:bg-amber-300 rounded-md flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                            title="Use 1 fast AI Vision call on Measure 1 to snap Divider #0 past the widest header and read the Concert Pitch key signature"
                          >
                            {isSnappingClefKey ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <Crosshair className="w-3 h-3" />
                            )}
                            <span>
                              {isSnappingClefKey ? 'AI Scanning...' : 'AI Snap Clef/Key'}
                            </span>
                          </button>

                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              onClick={() =>
                                nudgeVerticalBarlineOnPage(stage2PageNum, 0, -3)
                              }
                              className="px-1.5 py-1 text-[11px] font-mono bg-neutral-800 hover:bg-neutral-700 text-neutral-200 rounded-xs cursor-pointer"
                              title="Move M.1 Start left"
                            >
                              -3
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                nudgeVerticalBarlineOnPage(stage2PageNum, 0, 3)
                              }
                              className="px-1.5 py-1 text-[11px] font-mono bg-neutral-800 hover:bg-neutral-700 text-neutral-200 rounded-xs cursor-pointer"
                              title="Move M.1 Start right"
                            >
                              +3
                            </button>
                          </div>
                        </div>
                      </div>
                    )}

                    {/* Compact Transposed Keys Summary Table (Derived from 1 Concert Pitch Key) */}
                    {(() => {
                      const activeConcertFifths =
                        currentStage2Layout.concertFifths ?? scoreConcertFifths;
                      const staveHeaders =
                        currentStage2Layout.staveHeaders &&
                        currentStage2Layout.staveHeaders.length > 0
                          ? currentStage2Layout.staveHeaders
                          : deriveStaveHeadersFromConcertKey({
                              concertFifths: activeConcertFifths,
                              slicePartIds: currentStage2Layout.slicePartIds,
                              partsById,
                              dividers: currentStage2Layout.dividers,
                              systemLeftX: currentStage2Layout.systemLeftX,
                              m1StartX:
                                currentStage2Layout.verticalDividers[0] ??
                                currentStage2Layout.systemLeftX + 55,
                              hasEnsembleTimeSignature: Boolean(
                                currentStage2Layout.hasEnsembleTimeSignature
                              ),
                            });
                      const widestEntry = staveHeaders.find((h) => h.isWidestHeader);

                      return (
                        <div className="bg-black/50">
                          <button
                            type="button"
                            onClick={() => setShowClefKeyTable((prev) => !prev)}
                            className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left hover:bg-neutral-800/40 transition-colors cursor-pointer"
                          >
                            <div className="flex items-center gap-1.5 min-w-0">
                              {showClefKeyTable ? (
                                <ChevronDown className="w-3.5 h-3.5 text-neutral-400 shrink-0" />
                              ) : (
                                <ChevronRight className="w-3.5 h-3.5 text-neutral-400 shrink-0" />
                              )}
                              <span className="text-xs font-semibold text-neutral-200 truncate">
                                Written Keys (from Concert)
                              </span>
                            </div>
                            <span className="text-[11px] font-mono tabular-nums text-neutral-400 whitespace-nowrap shrink-0">
                              {formatFifthsLabel(activeConcertFifths)}
                              {widestEntry ? ` · widest #${widestEntry.staveIndex}` : ''}
                            </span>
                          </button>

                          {showClefKeyTable && (
                            <div className="border-t border-neutral-800/70">
                              {isSnappingClefKey || isAutoDetectingGaps ? (
                                <div className="px-3 py-4 flex items-center gap-2 text-xs text-neutral-400">
                                  <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400 shrink-0" />
                                  <span>
                                    AI scanning Measure 1 header &amp; Concert Pitch key...
                                  </span>
                                </div>
                              ) : staveHeaders.length === 0 ? (
                                <div className="px-3 py-3 text-xs text-neutral-500">
                                  Pick a <span className="text-neutral-300 font-medium">Concert Key</span> or click{' '}
                                  <span className="text-neutral-300 font-medium">AI Snap Clef/Key</span>.
                                </div>
                              ) : (
                                <div className="max-h-56 overflow-y-auto">
                                  <table className="w-full text-left border-collapse">
                                    <thead className="sticky top-0 bg-black/95 border-b border-neutral-800/80 text-[10px] uppercase tracking-wider text-neutral-500">
                                      <tr>
                                        <th className="py-1.5 pl-3 pr-2 font-medium">Stave</th>
                                        <th className="py-1.5 px-2 font-medium">Clef</th>
                                        <th className="py-1.5 px-2 font-medium">Written Key</th>
                                        <th className="py-1.5 pl-2 pr-3 font-medium text-right">
                                          Pitch
                                        </th>
                                      </tr>
                                    </thead>
                                    <tbody className="divide-y divide-neutral-800/50 text-[11px]">
                                      {staveHeaders.map((hdr, idx) => {
                                        const sliceIdx = Math.max(0, hdr.staveIndex - 1);
                                        const mappedPartId =
                                          currentStage2Layout.slicePartIds[sliceIdx] ??
                                          hdr.staveIndex;
                                        const mappedPart = partsById.get(mappedPartId);
                                        const transInfo = mappedPart
                                          ? getInstrumentTranspositionInfo(mappedPart)
                                          : null;
                                        const isRowHovered = hoveredSliceIdx === sliceIdx;

                                        return (
                                          <tr
                                            key={`hdr-${hdr.staveIndex}-${idx}`}
                                            onMouseEnter={() => setHoveredSliceIdx(sliceIdx)}
                                            onMouseLeave={() => setHoveredSliceIdx(null)}
                                            className={`transition-colors ${
                                              isRowHovered
                                                ? 'bg-amber-500/12'
                                                : hdr.isWidestHeader
                                                ? 'bg-amber-500/[0.06]'
                                                : 'hover:bg-neutral-800/35'
                                            }`}
                                          >
                                            <td className="py-1.5 pl-3 pr-2 whitespace-nowrap">
                                              <span className="font-mono tabular-nums text-neutral-400 mr-1.5">
                                                #{String(hdr.staveIndex).padStart(2, '0')}
                                              </span>
                                              <span className="text-neutral-200 font-medium">
                                                {mappedPart
                                                  ? mappedPart.shortName
                                                  : `Stave ${hdr.staveIndex}`}
                                              </span>
                                            </td>
                                            <td className="py-1.5 px-2 text-neutral-300 whitespace-nowrap">
                                              {formatClefDisplayName(hdr.clef)}
                                            </td>
                                            <td className="py-1.5 px-2 font-mono tabular-nums text-neutral-200 whitespace-nowrap">
                                              {hdr.keyLabel}
                                            </td>
                                            <td className="py-1.5 pl-2 pr-3 font-mono tabular-nums text-right whitespace-nowrap">
                                              {hdr.isWidestHeader ? (
                                                <span className="text-amber-300 font-semibold">
                                                  {transInfo?.shortTag || 'Concert'} · widest
                                                </span>
                                              ) : (
                                                <span className="text-neutral-400">
                                                  {transInfo?.shortTag || 'Concert'}
                                                </span>
                                              )}
                                            </td>
                                          </tr>
                                        );
                                      })}
                                    </tbody>
                                  </table>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })()}

                    {/* Measure Columns List */}
                    {Array.from(
                      {
                        length: Math.max(
                          0,
                          currentStage2Layout.verticalDividers.length - 1
                        ),
                      },
                      (_, mIdx) => mIdx
                    ).map((mIdx) => {
                      const leftX = currentStage2Layout.verticalDividers[mIdx];
                      const rightX = currentStage2Layout.verticalDividers[mIdx + 1];
                      const isHovered = hoveredMeasureColIdx === mIdx;

                      return (
                        <div
                          key={`mcol-${mIdx}`}
                          onMouseEnter={() => setHoveredMeasureColIdx(mIdx)}
                          onMouseLeave={() => setHoveredMeasureColIdx(null)}
                          className={`p-3 transition-colors ${
                            isHovered ? 'bg-emerald-500/10' : 'hover:bg-neutral-800/40'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div>
                              <div className="text-xs font-semibold text-neutral-200 flex items-center gap-2">
                                <span className="px-1.5 py-0.5 text-[10px] font-mono bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 rounded-xs">
                                  Measure #{mIdx + 1}
                                </span>
                                <span className="font-mono tabular-nums text-neutral-400 text-[11px]">
                                  X [{leftX} → {rightX}] (w:{rightX - leftX})
                                </span>
                              </div>
                            </div>

                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => splitMeasureColumnAtMidpoint(mIdx)}
                                title="Split this measure column in half with a new vertical barline"
                                className="px-2 py-0.5 text-[11px] font-medium text-neutral-300 bg-neutral-800 hover:bg-neutral-700 rounded-xs flex items-center gap-1 cursor-pointer"
                              >
                                <Plus className="w-3 h-3 text-emerald-400" />
                                <span>Split Bar</span>
                              </button>
                              {currentStage2Layout.verticalDividers.length > 2 && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    deleteVerticalBarlineOnPage(stage2PageNum, mIdx + 1)
                                  }
                                  title="Merge with next measure by removing right barline"
                                  className="p-1 text-neutral-400 hover:text-rose-300 hover:bg-rose-500/10 rounded-xs cursor-pointer"
                                >
                                  <Trash2 className="w-3 h-3" />
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Right Column (8 cols): Exact Same Score PDF with Prominent Vertical Barlines and Background Stave Ribbons */}
                <div className="lg:col-span-8 flex flex-col border border-neutral-800 bg-neutral-950 rounded-xl overflow-hidden">
                  {/* Toolbar */}
                  <div className="px-4 py-3 border-b border-neutral-800 flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2">
                      {pdfSession && sortedIncludedPages.length > 1 && (
                        <div className="flex items-center gap-1 bg-black border border-neutral-800 rounded-lg p-0.5">
                          <button
                            type="button"
                            disabled={
                              sortedIncludedPages.indexOf(stage2PageNum) <= 0 || isLoadingStage2Page
                            }
                            onClick={() => {
                              const currIdx = sortedIncludedPages.indexOf(stage2PageNum);
                              if (currIdx > 0) {
                                loadStage2Page(sortedIncludedPages[currIdx - 1]);
                              }
                            }}
                            className="p-1 text-neutral-400 hover:text-neutral-100 disabled:opacity-35 cursor-pointer"
                            title="Previous Selected Page"
                          >
                            <ChevronLeft className="w-4 h-4" />
                          </button>
                          <select
                            value={stage2PageNum}
                            disabled={isLoadingStage2Page}
                            onChange={(e) => loadStage2Page(parseInt(e.target.value, 10))}
                            className="bg-transparent text-xs font-mono tabular-nums text-neutral-200 px-1.5 py-0.5 focus:outline-none cursor-pointer"
                          >
                            {sortedIncludedPages.map((pNum, idx) => (
                              <option
                                key={pNum}
                                value={pNum}
                                className="bg-neutral-950 text-neutral-100"
                              >
                                Page {pNum} ({idx + 1} of {sortedIncludedPages.length} selected)
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            disabled={
                              sortedIncludedPages.indexOf(stage2PageNum) < 0 ||
                              sortedIncludedPages.indexOf(stage2PageNum) >=
                                sortedIncludedPages.length - 1 ||
                              isLoadingStage2Page
                            }
                            onClick={() => {
                              const currIdx = sortedIncludedPages.indexOf(stage2PageNum);
                              if (currIdx >= 0 && currIdx < sortedIncludedPages.length - 1) {
                                loadStage2Page(sortedIncludedPages[currIdx + 1]);
                              }
                            }}
                            className="p-1 text-neutral-400 hover:text-neutral-100 disabled:opacity-35 cursor-pointer"
                            title="Next Selected Page"
                          >
                            <ChevronRight className="w-4 h-4" />
                          </button>
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => addNewVerticalBarlineOnPage(stage2PageNum)}
                        className="px-2.5 py-1 text-xs font-medium text-neutral-200 bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 rounded-md flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                        title="Add a new vertical barline divider across all staves on this page"
                      >
                        <Plus className="w-3.5 h-3.5 text-emerald-400" />
                        <span>Add V-Barline</span>
                      </button>

                      <button
                        type="button"
                        disabled={isAutoDetectingGaps || isLoadingStage2Page}
                        onClick={() => handleAutoDetectGapsOnCurrentPage()}
                        className="px-2.5 py-1 text-xs font-medium text-neutral-300 bg-black hover:bg-neutral-800 border border-neutral-800 rounded-md flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                        title="Re-run automatic vertical barline detection on this page"
                      >
                        <RotateCcw
                          className={`w-3.5 h-3.5 ${
                            isAutoDetectingGaps ? 'animate-spin text-amber-400' : ''
                          }`}
                        />
                        <span>
                          {isAutoDetectingGaps ? 'Detecting Barlines...' : 'Auto-Detect Barlines'}
                        </span>
                      </button>

                      {pdfSession && sortedIncludedPages.length > 1 && (
                        <button
                          type="button"
                          onClick={syncCurrentDividersToAllPages}
                          className="px-2.5 py-1 text-xs font-medium text-amber-300 bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/30 rounded-md flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                          title="Copy this page's vertical barlines to all selected pages"
                        >
                          <CopyCheck className="w-3.5 h-3.5" />
                          <span>Sync Grid to {sortedIncludedPages.length} Pages</span>
                        </button>
                      )}

                      <div className="flex items-center gap-1 bg-black border border-neutral-800 rounded-lg px-1.5 py-1">
                        <button
                          type="button"
                          onClick={() =>
                            setZoomLevel((z) => Math.max(0.5, +(z - 0.15).toFixed(2)))
                          }
                          className="p-0.5 text-neutral-400 hover:text-neutral-100 cursor-pointer"
                          title="Zoom Out"
                        >
                          <ZoomOut className="w-3.5 h-3.5" />
                        </button>
                        <span className="text-xs font-mono tabular-nums text-neutral-300 px-1.5">
                          {Math.round(zoomLevel * 100)}%
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setZoomLevel((z) => Math.min(2.0, +(z + 0.15).toFixed(2)))
                          }
                          className="p-0.5 text-neutral-400 hover:text-neutral-100 cursor-pointer"
                          title="Zoom In"
                        >
                          <ZoomIn className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Exact Same Score Page Canvas with Prominent Vertical Barlines and Background Stave Ribbons */}
                  <div className="p-2.5 sm:p-4 lg:p-6 bg-black/80 overflow-auto max-h-[560px] lg:max-h-[760px] flex justify-start lg:justify-center items-start">
                    {stage2PageData?.fullPageImage && (
                      <div
                        ref={stage2CanvasRef}
                        className="relative bg-white shadow-xl select-none origin-top shrink-0"
                        style={{
                          width: `${Math.round(820 * zoomLevel)}px`,
                        }}
                      >
                        <img
                          src={stage2PageData.fullPageImage}
                          alt={`Score Page ${stage2PageNum}`}
                          referrerPolicy="no-referrer"
                          className="w-full h-auto block pointer-events-none"
                        />

                        {/* Stave Ribbons rendered in background for stave alignment context */}
                        {Array.from(
                          { length: currentStage2Layout.dividers.length - 1 },
                          (_, sIdx) => sIdx
                        ).map((sIdx) => {
                          const topY = currentStage2Layout.dividers[sIdx];
                          const botY = currentStage2Layout.dividers[sIdx + 1];
                          const assignedPartId =
                            currentStage2Layout.slicePartIds[sIdx] ?? 0;
                          const assignedPart = partsById.get(assignedPartId);
                          const secStyle = assignedPart
                            ? SECTION_COLORS[assignedPart.section] || SECTION_COLORS.Other
                            : SECTION_COLORS.Other;

                          const isRibbonHovered = hoveredSliceIdx === sIdx;

                          return (
                            <div
                              key={`bg-slice-${sIdx}`}
                              style={{
                                top: `${(topY / 1000) * 100}%`,
                                height: `${((botY - topY) / 1000) * 100}%`,
                                left: 0,
                                right: 0,
                              }}
                              className={`absolute pointer-events-none border-t border-b transition-colors ${
                                isRibbonHovered
                                  ? 'bg-amber-400/18 border-amber-400/60'
                                  : `border-neutral-300/40 ${
                                      assignedPart ? secStyle.ribbonBg : 'bg-neutral-500/5'
                                    }`
                              }`}
                            >
                              <div
                                style={{
                                  top: '50%',
                                  left: '6px',
                                  transform: 'translateY(-50%)',
                                  backgroundColor: '#0a0a0a',
                                  color: secStyle.accentHex,
                                }}
                                className="absolute px-1.5 py-0.5 text-[8px] leading-none font-mono font-medium rounded-xs opacity-75 shadow-xs whitespace-nowrap"
                              >
                                {assignedPart
                                  ? `#${String(assignedPart.staveIndex).padStart(2, '0')} ${assignedPart.shortName}`
                                  : `Stave #${sIdx + 1}`}
                              </div>
                            </div>
                          );
                        })}

                        {/* Shaded Clef/Key/Time Header Band and Draggable Vertical Barline Dividers */}
                        {currentStage2Layout.verticalDividers.length >= 2 &&
                          (() => {
                            const sysTopPct =
                              (currentStage2Layout.dividers[0] / 1000) * 100;
                            const sysBotPct =
                              (currentStage2Layout.dividers[
                                currentStage2Layout.dividers.length - 1
                              ] /
                                1000) *
                              100;
                            const sysHeightPct = Math.max(5, sysBotPct - sysTopPct);
                            const vBars = currentStage2Layout.verticalDividers;
                            const sysLeftX = Math.min(
                              currentStage2Layout.systemLeftX || 75,
                              vBars[0] - 10
                            );

                            return (
                              <>
                                {/* Shaded Clef / Key / Time Header Band (Excluded from Measure 1) */}
                                {vBars[0] > sysLeftX && (
                                  <div
                                    style={{
                                      top: `${sysTopPct}%`,
                                      height: `${sysHeightPct}%`,
                                      left: `${(sysLeftX / 1000) * 100}%`,
                                      width: `${((vBars[0] - sysLeftX) / 1000) * 100}%`,
                                    }}
                                    className="absolute bg-amber-500/20 border-l border-amber-500/60 pointer-events-none z-10"
                                  >
                                    <div className="absolute -top-4 left-1/2 -translate-x-1/2 px-1 py-0.5 text-[8px] font-mono font-bold bg-neutral-950 text-amber-300 border border-amber-500/40 rounded-xs whitespace-nowrap shadow">
                                      CLEF/KEY
                                    </div>
                                  </div>
                                )}

                                {/* Measure Column Badges across Top */}
                                {vBars.slice(0, -1).map((xVal, mIdx) => {
                                  const nextX = vBars[mIdx + 1];
                                  const isColHovered =
                                    hoveredMeasureColIdx === mIdx ||
                                    draggingVerticalDividerIdx === mIdx ||
                                    draggingVerticalDividerIdx === mIdx + 1;
                                  return (
                                    <div
                                      key={`mcol-band-${mIdx}`}
                                      style={{
                                        top: `${sysTopPct}%`,
                                        height: `${sysHeightPct}%`,
                                        left: `${(xVal / 1000) * 100}%`,
                                        width: `${((nextX - xVal) / 1000) * 100}%`,
                                      }}
                                      className={`absolute pointer-events-none transition-colors z-10 ${
                                        isColHovered ? 'bg-emerald-400/20' : ''
                                      }`}
                                    >
                                      {nextX - xVal >= 26 && (
                                        <div
                                          className={`absolute -top-4 left-1/2 -translate-x-1/2 px-1.5 py-0.5 text-[9px] font-mono font-bold rounded-xs whitespace-nowrap shadow ${
                                            isColHovered
                                              ? 'bg-emerald-400 text-black'
                                              : 'bg-neutral-950 text-emerald-300 border border-emerald-500/40'
                                          }`}
                                        >
                                          M.{mIdx + 1}
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}

                                {/* Interactive Vertical Barline Cut-Lines */}
                                {vBars.map((xVal, vIdx) => {
                                  const isDraggingV = draggingVerticalDividerIdx === vIdx;
                                  const isHoveredV = hoveredVerticalDividerIdx === vIdx;
                                  const isActiveV = isDraggingV || isHoveredV;
                                  const isM1Start = vIdx === 0;

                                  return (
                                    <div
                                      key={`vdivider-${vIdx}`}
                                      onMouseEnter={() => setHoveredVerticalDividerIdx(vIdx)}
                                      onMouseLeave={() => setHoveredVerticalDividerIdx(null)}
                                      onPointerDown={(e) => {
                                        e.stopPropagation();
                                        setDraggingVerticalDividerIdx(vIdx);
                                      }}
                                      style={{
                                        top: `${sysTopPct}%`,
                                        height: `${sysHeightPct}%`,
                                        left: `${(xVal / 1000) * 100}%`,
                                        transform: 'translateX(-50%)',
                                      }}
                                      className="absolute w-6 lg:w-3.5 flex flex-col items-center cursor-ew-resize z-30 group touch-none"
                                    >
                                      <div
                                        className={`h-full transition-all ${
                                          isActiveV
                                            ? 'border-l-2 border-amber-400 shadow-sm'
                                            : isM1Start
                                            ? 'border-l-2 border-dashed border-amber-500/90 group-hover:border-amber-300'
                                            : 'border-l border-emerald-500/85 group-hover:border-amber-400'
                                        }`}
                                      />
                                      <div
                                        className={`absolute -bottom-5 px-1.5 py-0.5 rounded-xs font-mono text-[9px] leading-none flex items-center gap-0.5 shadow-sm whitespace-nowrap transition-colors ${
                                          isActiveV
                                            ? 'bg-amber-400 text-black font-semibold'
                                            : isM1Start
                                            ? 'bg-amber-500/95 text-black font-semibold'
                                            : 'bg-neutral-950 text-emerald-300 border border-emerald-500/40 group-hover:bg-amber-400 group-hover:text-black'
                                        }`}
                                      >
                                        <span>
                                          {isM1Start ? `M.1:${xVal}` : `B${vIdx}:${xVal}`}
                                        </span>
                                        {vBars.length > 2 && (
                                          <button
                                            type="button"
                                            onPointerDown={(e) => e.stopPropagation()}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              deleteVerticalBarlineOnPage(
                                                stage2PageNum,
                                                vIdx
                                              );
                                            }}
                                            title="Delete this vertical barline divider"
                                            className="ml-0.5 hover:text-rose-600 cursor-pointer font-bold"
                                          >
                                            ×
                                          </button>
                                        )}
                                      </div>
                                    </div>
                                  );
                                })}
                              </>
                            );
                          })()}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

{/* STAGE 4: EDIT PARTIFI STRIPS IN POST         */}
            {/* ===================================================================== */}
            {activeStage === 'stage3_strips' && analysisResult && (
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
                {/* Left Column (4 cols): Instrument Selector for Partifi Measure Grid */}
                <div className="lg:col-span-4 flex flex-col border border-neutral-800 bg-neutral-950 rounded-xl overflow-hidden">
                  <div className="p-4 border-b border-neutral-800 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="text-sm font-semibold text-neutral-100">
                        Select Instrument Part
                      </h2>
                      <span className="text-xs font-mono tabular-nums text-neutral-400">
                        {analysisResult.parts.length} Parts
                      </span>
                    </div>

                    {/* Scope Toggle: Stitch All Selected Pages vs Current Page */}
                    <div className="flex items-center gap-1 p-1 bg-black border border-neutral-800 rounded-lg">
                      <button
                        type="button"
                        onClick={() => setStitchAllPages(true)}
                        className={`flex-1 px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                          stitchAllPages
                            ? 'bg-neutral-800 text-neutral-100'
                            : 'text-neutral-400 hover:text-neutral-200'
                        }`}
                      >
                        Selected Pages ({compressPageRanges(sortedIncludedPages)})
                      </button>
                      <button
                        type="button"
                        onClick={() => setStitchAllPages(false)}
                        className={`flex-1 px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                          !stitchAllPages
                            ? 'bg-neutral-800 text-neutral-100'
                            : 'text-neutral-400 hover:text-neutral-200'
                        }`}
                      >
                        Page {stage2PageNum} Only
                      </button>
                    </div>

                    {/* Display Mode Toggle: Strip + Measure Grid vs Measure Grid Only */}
                    <div className="flex items-center gap-1 p-1 bg-black border border-neutral-800 rounded-lg text-xs">
                      <button
                        type="button"
                        onClick={() => setStage3ViewMode('grid_and_strips')}
                        className={`flex-1 px-2 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                          stage3ViewMode === 'grid_and_strips'
                            ? 'bg-neutral-800 text-amber-300'
                            : 'text-neutral-400 hover:text-neutral-200'
                        }`}
                      >
                        Strip + Measure Grid
                      </button>
                      <button
                        type="button"
                        onClick={() => setStage3ViewMode('strips_only')}
                        className={`flex-1 px-2 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                          stage3ViewMode === 'strips_only'
                            ? 'bg-neutral-800 text-sky-300'
                            : 'text-neutral-400 hover:text-neutral-200'
                        }`}
                      >
                        Full Strips Only
                      </button>
                    </div>
                  </div>

                  <div className="max-h-[680px] overflow-y-auto divide-y divide-neutral-800/60">
                    {analysisResult.parts.map((part) => {
                      const isSelected = selectedStripPartId === part.staveIndex;
                      const secStyle = SECTION_COLORS[part.section] || SECTION_COLORS.Other;
                      return (
                        <button
                          key={part.staveIndex}
                          type="button"
                          onClick={() => setSelectedStripPartId(part.staveIndex)}
                          className={`w-full text-left px-4 py-2.5 flex items-center justify-between gap-3 transition-colors cursor-pointer ${
                            isSelected
                              ? 'bg-amber-500/15 border-r-2 border-amber-400'
                              : 'hover:bg-neutral-800/50'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-medium text-neutral-100 truncate">
                              <span className="font-mono tabular-nums text-neutral-400 mr-2">
                                #{String(part.staveIndex).padStart(2, '0')}
                              </span>
                              <span>{part.name}</span>
                            </div>
                            <div className="text-[11px] text-neutral-400 font-mono">
                              {part.shortName} · <span className={secStyle.text}>{part.section}</span> ·{' '}
                              {part.clef} · {part.transposition}
                            </div>
                          </div>
                          <span className="text-xs font-mono text-neutral-400 shrink-0">
                            {part.shortName}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Right Column (8 cols): Interactive Partifi Measure Grid & Stave Strip Slicer */}
                <div className="lg:col-span-8 flex flex-col border border-neutral-800 bg-neutral-950 rounded-xl overflow-hidden">
                  <div className="px-4 py-3 border-b border-neutral-800 flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0">
                      <h3 className="text-sm font-semibold text-neutral-100 flex items-center gap-2">
                        <LayoutGrid className="w-4 h-4 text-amber-400 shrink-0" />
                        <span className="truncate">
                          Edit System Strips —{' '}
                          {partsById.get(selectedStripPartId)?.name || 'Selected Part'}
                        </span>
                      </h3>
                      <p className="text-xs text-neutral-400 mt-0.5">
                        Refine horizontal strip boundaries, vertical barlines, and sliced measure grid cells in post before transcribing in Step 5.
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <select
                        value={selectedStripPartId}
                        onChange={(e) => setSelectedStripPartId(parseInt(e.target.value, 10))}
                        aria-label="Quick select instrument part"
                        className="lg:hidden bg-black border border-neutral-700 rounded-md px-2 py-1 text-xs font-mono text-amber-300 focus:outline-none focus:border-amber-400"
                      >
                        {analysisResult.parts.map((p) => (
                          <option key={`mob-s3-p-${p.staveIndex}`} value={p.staveIndex}>
                            #{String(p.staveIndex).padStart(2, '0')} {p.name}
                          </option>
                        ))}
                      </select>
                      <span className="text-xs font-mono tabular-nums text-neutral-400">
                        {stitchedStrips.length}{' '}
                        {stitchedStrips.length === 1 ? 'System' : 'Systems'}
                      </span>
                    </div>
                  </div>

                  <div className="p-6 bg-black/80 overflow-y-auto max-h-[780px] space-y-6">
                    {isBuildingStrips ? (
                      <div className="py-20 text-center">
                        <Loader2 className="w-6 h-6 animate-spin text-amber-400 mx-auto mb-2" />
                        <p className="text-xs text-neutral-400">
                          Slicing stave strips and measure grid across score pages...
                        </p>
                      </div>
                    ) : stitchedStrips.length > 0 ? (
                      stitchedStrips.map((strip, idx) => {
                        const sKey = getStripKey(strip);
                        const pageLayout = pageDividers[strip.pageNumber];
                        const pageBars =
                          pageLayout?.verticalDividers &&
                          pageLayout.verticalDividers.length >= 2
                            ? pageLayout.verticalDividers
                            : [135, 350, 565, 780, 965];
                        const isAddingBarHere =
                          addingBarlineOnStage3Page === strip.pageNumber;

                        return (
                          <div
                            key={`${strip.pageNumber}-${idx}`}
                            className="border border-neutral-800 bg-neutral-950 rounded-xl overflow-hidden shadow-lg"
                          >
                            {/* Strip & Measure Grid Control Bar */}
                            <div className="px-3.5 py-2.5 border-b border-neutral-800 flex flex-wrap items-center justify-between gap-2 bg-neutral-950">
                              <div className="flex flex-wrap items-center gap-2 text-xs font-mono tabular-nums text-neutral-300">
                                <span className="font-semibold text-neutral-100">
                                  Page {strip.pageNumber} · Stave #
                                  {String(strip.staveIndex).padStart(2, '0')} ({strip.shortName})
                                </span>
                                <span className="text-neutral-600" aria-hidden="true">·</span>
                                <span className="text-[11px] text-emerald-300 font-medium">
                                  {Math.max(0, pageBars.length - 1)} Measures
                                </span>

                                {/* Inline Horizontal Stave Boundary Nudge Controls */}
                                <div className="flex items-center gap-1 bg-black border border-neutral-800 rounded-md px-1.5 py-0.5 text-[11px]">
                                  <span className="text-sky-300">Top Y:{strip.ymin}</span>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      nudgeHorizontalDividerOnPage(
                                        strip.pageNumber,
                                        strip.sliceIndex,
                                        -2
                                      )
                                    }
                                    className="px-1 hover:bg-neutral-800 text-neutral-300 rounded-xs cursor-pointer"
                                    title="Move Top Horizontal Stave Divider Up (-2)"
                                  >
                                    ↑
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      nudgeHorizontalDividerOnPage(
                                        strip.pageNumber,
                                        strip.sliceIndex,
                                        2
                                      )
                                    }
                                    className="px-1 hover:bg-neutral-800 text-neutral-300 rounded-xs cursor-pointer"
                                    title="Move Top Horizontal Stave Divider Down (+2)"
                                  >
                                    ↓
                                  </button>
                                  <span className="text-neutral-600">|</span>
                                  <span className="text-sky-300">Bot Y:{strip.ymax}</span>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      nudgeHorizontalDividerOnPage(
                                        strip.pageNumber,
                                        strip.sliceIndex + 1,
                                        -2
                                      )
                                    }
                                    className="px-1 hover:bg-neutral-800 text-neutral-300 rounded-xs cursor-pointer"
                                    title="Move Bottom Horizontal Stave Divider Up (-2)"
                                  >
                                    ↑
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      nudgeHorizontalDividerOnPage(
                                        strip.pageNumber,
                                        strip.sliceIndex + 1,
                                        2
                                      )
                                    }
                                    className="px-1 hover:bg-neutral-800 text-neutral-300 rounded-xs cursor-pointer"
                                    title="Move Bottom Horizontal Stave Divider Down (+2)"
                                  >
                                    ↓
                                  </button>
                                </div>
                              </div>

                              {/* Vertical Barline Controls */}
                              <div className="flex flex-wrap items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setAddingBarlineOnStage3Page((prev) =>
                                      prev === strip.pageNumber ? null : strip.pageNumber
                                    )
                                  }
                                  className={`px-2 py-1 text-[11px] font-medium rounded-md border flex items-center gap-1 transition-colors cursor-pointer ${
                                    isAddingBarHere
                                      ? 'bg-emerald-400 text-black border-emerald-300 font-semibold'
                                      : 'bg-black text-emerald-300 border-neutral-800 hover:border-emerald-500/50'
                                  }`}
                                  title="Click anywhere on the strip below to add a vertical barline divider across this page"
                                >
                                  <Plus className="w-3 h-3" />
                                  <span>
                                    {isAddingBarHere ? 'Click Strip to Add Bar...' : 'Add Barline'}
                                  </span>
                                </button>

                                <button
                                  type="button"
                                  onClick={() =>
                                    handleAutoDetectGapsOnCurrentPage(strip.pageNumber)
                                  }
                                  className="px-2 py-1 text-[11px] font-medium text-neutral-300 bg-black hover:bg-neutral-800 border border-neutral-800 rounded-md flex items-center gap-1 cursor-pointer"
                                  title="Re-detect vertical barlines across all staves on this page"
                                >
                                  <RotateCcw className="w-3 h-3" />
                                  <span>Auto Grid</span>
                                </button>
                              </div>
                            </div>

                            {/* Interactive Full Stave Strip with Draggable Vertical Barlines & Clef Header Shade */}
                            <div className="p-3 bg-black/60">
                              <div
                                onPointerDown={(e) => {
                                  if (isAddingBarHere) {
                                    const rect = e.currentTarget.getBoundingClientRect();
                                    if (rect.width > 0) {
                                      const clickX = Math.max(
                                        25,
                                        Math.min(
                                          992,
                                          Math.round(
                                            ((e.clientX - rect.left) / rect.width) * 1000
                                          )
                                        )
                                      );
                                      addNewVerticalBarlineOnPage(strip.pageNumber, clickX);
                                      setAddingBarlineOnStage3Page(null);
                                    }
                                  }
                                }}
                                onPointerMove={(e) => {
                                  if (
                                    draggingStage3StripBarline &&
                                    draggingStage3StripBarline.pageNum === strip.pageNumber
                                  ) {
                                    const rect = e.currentTarget.getBoundingClientRect();
                                    if (rect.width > 0) {
                                      const rawX = Math.round(
                                        ((e.clientX - rect.left) / rect.width) * 1000
                                      );
                                      const bIdx = draggingStage3StripBarline.barIdx;
                                      const minX =
                                        bIdx === 0 ? 30 : pageBars[bIdx - 1] + 20;
                                      const maxX =
                                        bIdx === pageBars.length - 1
                                          ? 995
                                          : pageBars[bIdx + 1] - 20;
                                      const clampedX = Math.max(
                                        minX,
                                        Math.min(maxX, rawX)
                                      );
                                      const updated = [...pageBars];
                                      updated[bIdx] = clampedX;
                                      updateBarlinesForStripAndPage(
                                        sKey,
                                        strip.pageNumber,
                                        updated
                                      );
                                    }
                                  }
                                }}
                                onPointerUp={() => setDraggingStage3StripBarline(null)}
                                onPointerCancel={() => setDraggingStage3StripBarline(null)}
                                onPointerLeave={() => setDraggingStage3StripBarline(null)}
                                className={`relative bg-white rounded-md overflow-hidden select-none border ${
                                  isAddingBarHere
                                    ? 'border-emerald-400 cursor-crosshair'
                                    : 'border-neutral-700'
                                }`}
                              >
                                <img
                                  src={strip.imageDataUrl}
                                  alt={`${strip.partName} Page ${strip.pageNumber} Stave Strip`}
                                  referrerPolicy="no-referrer"
                                  className="w-full h-auto block pointer-events-none"
                                />

                                {/* Shaded Clef / Key Signature Header Region (0 → pageBars[0]) */}
                                {pageBars.length > 0 && pageBars[0] > 15 && (
                                  <div
                                    style={{
                                      left: 0,
                                      width: `${pageBars[0] / 10}%`,
                                    }}
                                    className="absolute top-0 bottom-0 bg-amber-500/15 border-r border-dashed border-amber-500/60 pointer-events-none"
                                  >
                                    <span className="absolute top-1 left-1.5 px-1 py-0.5 text-[9px] font-mono font-bold bg-black/85 text-amber-300 border border-amber-500/40 rounded-xs">
                                      Clef/Key Header
                                    </span>
                                  </div>
                                )}

                                {/* Draggable Vertical Barlines & Measure Number Badges */}
                                {pageBars.map((xNorm, bIdx) => {
                                  const nextX = pageBars[bIdx + 1];
                                  const isM1Start = bIdx === 0;
                                  return (
                                    <React.Fragment key={`s3-bar-${bIdx}`}>
                                      {nextX !== undefined && nextX - xNorm > 25 && (
                                        <div
                                          style={{
                                            left: `${((xNorm + nextX) * 0.5) / 10}%`,
                                          }}
                                          className="absolute top-1 -translate-x-1/2 px-1.5 py-0.5 text-[10px] font-mono font-bold bg-black/85 text-emerald-300 border border-emerald-500/40 rounded-xs pointer-events-none"
                                        >
                                          M.{bIdx + 1}
                                        </div>
                                      )}

                                      <div
                                        style={{ left: `${xNorm / 10}%` }}
                                        onPointerDown={(e) => {
                                          e.stopPropagation();
                                          setDraggingStage3StripBarline({
                                            pageNum: strip.pageNumber,
                                            barIdx: bIdx,
                                          });
                                        }}
                                        className="absolute top-0 bottom-0 -translate-x-1/2 w-6 lg:w-3.5 group cursor-ew-resize z-10 flex flex-col items-center touch-none"
                                        title={
                                          isM1Start
                                            ? `M.1 Start (X=${xNorm}) — Drag right past the Clef & Key Signature`
                                            : `Barline #${bIdx} (X=${xNorm}) — Drag horizontally or click × to remove`
                                        }
                                      >
                                        <div
                                          className={`h-full transition-all ${
                                            isM1Start
                                              ? 'w-0.5 bg-amber-500 group-hover:bg-amber-300 group-hover:w-1'
                                              : 'w-0.5 bg-emerald-500/90 group-hover:bg-amber-400 group-hover:w-1'
                                          }`}
                                        />
                                        {pageBars.length > 2 && (
                                          <button
                                            type="button"
                                            onPointerDown={(e) => e.stopPropagation()}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              deleteVerticalBarlineOnPage(
                                                strip.pageNumber,
                                                bIdx
                                              );
                                            }}
                                            className="opacity-100 lg:opacity-0 lg:group-hover:opacity-100 absolute bottom-1 w-4 h-4 rounded-full bg-rose-600 text-white text-[10px] font-bold flex items-center justify-center shadow cursor-pointer"
                                            title="Delete this vertical barline"
                                          >
                                            ×
                                          </button>
                                        )}
                                      </div>
                                    </React.Fragment>
                                  );
                                })}
                              </div>
                            </div>

                            {/* SLICED 2D MEASURE GRID CELLS (Measure #1 .. #M) */}
                            {stage3ViewMode === 'grid_and_strips' &&
                              pageBars.length >= 2 && (
                                <div className="p-3.5 bg-black border-t border-neutral-800/80 space-y-2.5">
                                  <div className="flex items-center justify-between text-[11px] text-neutral-400">
                                    <span className="font-semibold text-neutral-300">
                                      Sliced Measure Grid Cells ({pageBars.length - 1} Measures)
                                    </span>
                                    <span>
                                      Drag the vertical barlines above or click Split/Merge on any measure cell
                                    </span>
                                  </div>

                                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2.5">
                                    {pageBars.slice(0, -1).map((leftX, mIdx) => {
                                      const rightX = pageBars[mIdx + 1];
                                      const spanNorm = Math.max(15, rightX - leftX);
                                      const widthScalePct = (1000 / spanNorm) * 100;
                                      const offsetLeftPct = -(leftX / spanNorm) * 100;

                                      return (
                                        <div
                                          key={`grid-cell-${strip.pageNumber}-${mIdx}`}
                                          className="border border-neutral-800 bg-neutral-950 rounded-lg overflow-hidden flex flex-col justify-between"
                                        >
                                          <div className="px-2 py-1 border-b border-neutral-800/80 flex items-center justify-between gap-1 text-[10px] font-mono">
                                            <span className="font-bold text-emerald-300">
                                              M.{mIdx + 1}{' '}
                                              <span className="text-neutral-500 font-normal">
                                                [{leftX}–{rightX}]
                                              </span>
                                            </span>
                                            <div className="flex items-center gap-1">
                                              <button
                                                type="button"
                                                onClick={() => {
                                                  const midX = Math.round(
                                                    (leftX + rightX) / 2
                                                  );
                                                  if (
                                                    midX - leftX >= 18 &&
                                                    rightX - midX >= 18
                                                  ) {
                                                    addNewVerticalBarlineOnPage(
                                                      strip.pageNumber,
                                                      midX
                                                    );
                                                  }
                                                }}
                                                className="px-1 py-0.5 bg-neutral-800 hover:bg-neutral-700 text-neutral-300 rounded-xs cursor-pointer"
                                                title="Split this measure cell in two"
                                              >
                                                Split
                                              </button>
                                              {pageBars.length > 2 && (
                                                <button
                                                  type="button"
                                                  onClick={() =>
                                                    deleteVerticalBarlineOnPage(
                                                      strip.pageNumber,
                                                      mIdx + 1
                                                    )
                                                  }
                                                  className="px-1 py-0.5 text-neutral-400 hover:text-rose-300 hover:bg-rose-500/10 rounded-xs cursor-pointer"
                                                  title="Merge with next measure"
                                                >
                                                  ×
                                                </button>
                                              )}
                                            </div>
                                          </div>

                                          {/* Cropped Single-Measure Viewport */}
                                          <div className="relative w-full overflow-hidden bg-white p-1">
                                            <div className="w-full overflow-hidden relative">
                                              <img
                                                src={strip.imageDataUrl}
                                                alt={`Measure ${mIdx + 1}`}
                                                referrerPolicy="no-referrer"
                                                style={{
                                                  width: `${widthScalePct}%`,
                                                  maxWidth: 'none',
                                                  marginLeft: `${offsetLeftPct}%`,
                                                }}
                                                className="block h-auto pointer-events-none"
                                              />
                                            </div>
                                          </div>
                                        </div>
                                      );
                                    })}
                                  </div>
                                </div>
                              )}

                          </div>
                        );
                      })
                    ) : (
                      <div className="py-16 text-center">
                        <p className="text-sm text-neutral-400">
                          No slices are currently assigned to this instrument part. Adjust or assign a slice in Step 2 (Horizontal Staves).
                        </p>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* ===================================================================== */}
            {/* STAGE 5: TRANSCRIBE TO MUSICXML (BUILT-IN HOMR ENGINE)                */}
            {/* ===================================================================== */}
            {activeStage === 'stage5_homr' && analysisResult && (
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
                {/* Left Column (4 cols): Part Selector, Concert Key & Full-Score Orchestration */}
                <div className="lg:col-span-4 flex flex-col border border-neutral-800 bg-neutral-950 rounded-xl overflow-hidden">
                  <div className="p-4 border-b border-neutral-800 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="text-sm font-semibold text-neutral-100">
                        Parts & Full Score Export
                      </h2>
                      <span className="text-xs font-mono tabular-nums text-neutral-400">
                        {combinedFullScore?.partCount || 0}/{analysisResult.parts.length} ready
                      </span>
                    </div>

                    <div className="flex items-center gap-1 p-1 bg-black border border-neutral-800 rounded-lg">
                      <button
                        type="button"
                        disabled={isTranscribingAllParts}
                        onClick={() => setStitchAllPages(true)}
                        className={`flex-1 px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer disabled:opacity-45 ${
                          stitchAllPages
                            ? 'bg-neutral-800 text-neutral-100'
                            : 'text-neutral-400 hover:text-neutral-200'
                        }`}
                      >
                        Selected Pages ({compressPageRanges(sortedIncludedPages)})
                      </button>
                      <button
                        type="button"
                        disabled={isTranscribingAllParts}
                        onClick={() => setStitchAllPages(false)}
                        className={`flex-1 px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer disabled:opacity-45 ${
                          !stitchAllPages
                            ? 'bg-neutral-800 text-neutral-100'
                            : 'text-neutral-400 hover:text-neutral-200'
                        }`}
                      >
                        Page {stage2PageNum} Only
                      </button>
                    </div>

                    {/* Concert Pitch Key selector — injects exact written key & <transpose> into every XML */}
                    <div className="flex items-center justify-between gap-2 bg-black border border-neutral-800 rounded-lg px-2.5 py-1.5">
                      <span className="text-[11px] font-medium text-neutral-400 whitespace-nowrap">
                        Concert Key
                      </span>
                      <select
                        value={scoreConcertFifths}
                        onChange={(e) =>
                          handleChangeConcertKeyOnCurrentPage(parseInt(e.target.value, 10))
                        }
                        className="bg-transparent text-xs font-mono text-amber-300 focus:outline-none cursor-pointer text-right"
                      >
                        {CONCERT_KEY_OPTIONS.map((opt) => (
                          <option
                            key={`s5-ck-${opt.fifths}`}
                            value={opt.fifths}
                            className="bg-neutral-950 text-neutral-100"
                          >
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    {/* Full-Score Multi-Part Transcription Controls */}
                    <div className="space-y-2 pt-0.5">
                      <div className="flex items-center gap-2">
                        {isTranscribingAllParts ? (
                          <button
                            type="button"
                            onClick={() => {
                              void handleKillAllTranscriptions('orchestral');
                            }}
                            className="md3-btn-tonal-danger flex-1 px-3 py-2 text-xs font-semibold flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer"
                          >
                            <Square className="w-3 h-3 fill-current" />
                            <span>Kill Batch Now</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={
                              !pdfSession ||
                              (combinedFullScore?.partCount || 0) >= analysisResult.parts.length
                            }
                            onClick={handleTranscribeAllParts}
                            className="md3-btn-filled flex-1 px-3 py-2 text-xs font-semibold flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                          >
                            <Layers className="w-3.5 h-3.5" />
                            <span>
                              {(combinedFullScore?.partCount || 0) > 0 &&
                              (combinedFullScore?.partCount || 0) < analysisResult.parts.length
                                ? `Transcribe Remaining (${analysisResult.parts.length - (combinedFullScore?.partCount || 0)})`
                                : (combinedFullScore?.partCount || 0) >= analysisResult.parts.length
                                ? 'All Parts Transcribed'
                                : `Transcribe All ${analysisResult.parts.length} Parts`}
                            </span>
                          </button>
                        )}
                      </div>

                      {transcribeAllProgress && (
                        <div className="bg-black border border-neutral-800 rounded-lg p-2.5 space-y-1.5">
                          <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
                            <span className="text-amber-300 truncate">
                              Part {transcribeAllProgress.currentPartIdx}/
                              {transcribeAllProgress.totalParts} ·{' '}
                              {transcribeAllProgress.currentPartName}
                            </span>
                            <Loader2 className="w-3 h-3 animate-spin text-amber-400 shrink-0" />
                          </div>
                          <div className="h-1 w-full bg-neutral-900 rounded-full overflow-hidden">
                            <div
                              className="h-full bg-amber-400 transition-all duration-300"
                              style={{
                                width: `${Math.round(
                                  (transcribeAllProgress.currentPartIdx /
                                    Math.max(1, transcribeAllProgress.totalParts)) *
                                    100
                                )}%`,
                              }}
                            />
                          </div>
                          <div className="text-[11px] text-neutral-400 truncate">
                            {transcribeAllProgress.detail}
                          </div>
                        </div>
                      )}

                      {combinedFullScore && combinedFullScore.partCount >= 2 && (
                        <div className="space-y-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              triggerMusicXmlDownload(
                                combinedFullScore.musicxml,
                                combinedFullScore.filename
                              )
                            }
                            className="md3-btn-filled-emerald w-full px-3 py-2 text-xs font-semibold flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5" />
                            <span>
                              Full Score ({combinedFullScore.partCount} Parts .musicxml)
                            </span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              try {
                                triggerMidiDownload(
                                  combinedFullScore.musicxml,
                                  combinedFullScore.filename
                                );
                              } catch (err: any) {
                                setErrorMessage(err?.message || 'Could not export Full Score MIDI.');
                              }
                            }}
                            className="md3-btn-tonal w-full px-3 py-2 text-xs font-semibold flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5" />
                            <span>Full Score MIDI (.mid)</span>
                          </button>
                        </div>
                      )}

                      {transcribedIndividualParts.length >= 1 && (
                        <button
                          type="button"
                          disabled={isExportingZip}
                          onClick={() => void handleDownloadPartsZip()}
                          className="md3-btn-outlined w-full px-3 py-2 text-xs font-semibold text-neutral-100 flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-50"
                        >
                          {isExportingZip ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                          ) : (
                            <FolderArchive className="w-3.5 h-3.5 text-amber-400" />
                          )}
                          <span>
                            {isExportingZip
                              ? 'Building .zip...'
                              : `Export Parts Bundle (${transcribedIndividualParts.length} .zip)`}
                          </span>
                        </button>
                      )}

                      {/* Partitura Project Archive (.ptra) + In-App Owner Lock Controls */}
                      <div className="pt-2 border-t border-neutral-800/80 space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-mono text-neutral-400">
                            Partitura Archive (.ptra)
                          </span>
                          <button
                            type="button"
                            onClick={handleToggleOwnerLock}
                            title={
                              currentUser
                                ? lockPtraToOwner
                                  ? `Owner Lock ON: AES-256-GCM encrypted for ${currentUser.email}`
                                  : 'Click to lock exported .ptra files to your Google Account'
                                : 'Sign in with Google to lock exported .ptra files to your owner account'
                            }
                            className={`px-2 py-0.5 text-[11px] font-medium rounded border inline-flex items-center gap-1 whitespace-nowrap cursor-pointer transition-colors ${
                              lockPtraToOwner && currentUser
                                ? 'text-amber-200 bg-amber-500/15 border-amber-500/45'
                                : 'text-neutral-300 bg-black border-neutral-800 hover:border-neutral-700'
                            }`}
                          >
                            {lockPtraToOwner && currentUser ? (
                              <Lock className="w-3 h-3 text-amber-400" />
                            ) : (
                              <Unlock className="w-3 h-3 text-neutral-400" />
                            )}
                            <span>
                              {lockPtraToOwner && currentUser ? 'Locked to Owner' : 'Unlocked'}
                            </span>
                          </button>
                        </div>

                        <button
                          type="button"
                          disabled={isExportingPtra}
                          onClick={() => void handleExportCurrentOrchestralPtra()}
                          title="Export complete .ptra project archive (source PDF, grid layout, MusicXML, MIDI, and text note previews)"
                          className="md3-btn-outlined w-full px-3 py-2 text-xs font-semibold text-neutral-100 flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-50"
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
                              ? 'Building .ptra Archive...'
                              : lockPtraToOwner && currentUser
                              ? 'Export Owner-Locked Project (.ptra)'
                              : 'Export Complete Project (.ptra)'}
                          </span>
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="max-h-[620px] overflow-y-auto divide-y divide-neutral-800/60">
                    {analysisResult.parts.map((part) => {
                      const isSelected = selectedStripPartId === part.staveIndex;
                      const secStyle = SECTION_COLORS[part.section] || SECTION_COLORS.Other;
                      const partKey = `part-${part.staveIndex}`;
                      const hasXml = Boolean(homrResultsByKey[partKey]);
                      const isRunning = Boolean(transcribingKeys[partKey]);
                      const transInfo = getInstrumentTranspositionInfo(part);
                      const writtenKeyText = transInfo.isUnpitched
                        ? 'Unpitched'
                        : formatFifthsLabel(
                            normalizeFifths(scoreConcertFifths + transInfo.fifthsOffset)
                          );

                      return (
                        <button
                          key={`homr-part-${part.staveIndex}`}
                          type="button"
                          onClick={() => setSelectedStripPartId(part.staveIndex)}
                          className={`w-full text-left px-4 py-2.5 flex items-center justify-between gap-3 transition-colors cursor-pointer ${
                            isSelected
                              ? 'bg-amber-500/15 border-r-2 border-amber-400'
                              : 'hover:bg-neutral-800/50'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-medium text-neutral-100 truncate">
                              <span className="font-mono tabular-nums text-neutral-400 mr-2">
                                #{String(part.staveIndex).padStart(2, '0')}
                              </span>
                              <span>{part.name}</span>
                            </div>
                            <div className="text-[11px] text-neutral-400 font-mono truncate">
                              <span className={secStyle.text}>{part.section}</span> · {part.clef} ·{' '}
                              {writtenKeyText} · {transInfo.shortTag}
                            </div>
                          </div>
                          <span className="text-[11px] font-mono shrink-0">
                            {isRunning ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                            ) : hasXml ? (
                              <span className="text-emerald-300 font-semibold">XML ready</span>
                            ) : (
                              <span className="text-neutral-500">{part.shortName}</span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Right Column (8 cols): Dedicated In-App homr Transcription Studio */}
                <div className="lg:col-span-8 flex flex-col md3-card-elevated overflow-hidden">
                  <div className="px-4 py-3.5 border-b border-neutral-800 flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0">
                      <h3 className="text-sm font-semibold text-neutral-100 flex items-center gap-2">
                        <Music className="w-4 h-4 text-amber-400 shrink-0" />
                        <span className="truncate">
                          homr Note Recognition —{' '}
                          {partsById.get(selectedStripPartId)?.name || 'Selected Part'}
                        </span>
                      </h3>
                      <p className="text-xs text-neutral-400 mt-0.5">
                        Automatically injects verified instrument name, clef, derived written key, and <span className="font-mono text-neutral-300">&lt;transpose&gt;</span> tags — with automatic multi-batch stitching for scores of any length.
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                      <select
                        value={selectedStripPartId}
                        onChange={(e) => setSelectedStripPartId(parseInt(e.target.value, 10))}
                        aria-label="Quick select instrument part for transcription"
                        className="lg:hidden bg-black border border-neutral-700 rounded-md px-2 py-1 text-xs font-mono text-amber-300 focus:outline-none focus:border-amber-400"
                      >
                        {analysisResult.parts.map((p) => (
                          <option key={`mob-s5-p-${p.staveIndex}`} value={p.staveIndex}>
                            #{String(p.staveIndex).padStart(2, '0')} {p.name}
                          </option>
                        ))}
                      </select>
                      <span className="text-xs font-mono tabular-nums text-neutral-400">
                        {stitchedStrips.length}{' '}
                        {stitchedStrips.length === 1 ? 'System' : 'Systems'}
                      </span>
                      {transcribingKeys[`part-${selectedStripPartId}`] ? (
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-mono text-amber-300 bg-black border border-neutral-800 rounded-lg">
                            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                            <span>
                              {transcribingStatusByKey[`part-${selectedStripPartId}`] ||
                                'Transcribing Part...'}
                            </span>
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              void handleCancelOrchestralKey(`part-${selectedStripPartId}`)
                            }
                            className="md3-btn-tonal-danger px-3 py-2 text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            <Square className="w-3 h-3 fill-current" />
                            <span>Kill</span>
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          disabled={
                            isBuildingStrips ||
                            isTranscribingAllParts ||
                            stitchedStrips.length === 0
                          }
                          onClick={() => {
                            const targetPart = partsById.get(selectedStripPartId);
                            const partName =
                              targetPart?.shortName || `part_${selectedStripPartId}`;
                            const stripMeasureCounts = stitchedStrips.map((s) =>
                              Math.max(
                                1,
                                (pageDividersRef.current[s.pageNumber]?.verticalDividers?.length ?? 5) - 1
                              )
                            );
                            runHomrTranscription(
                              `part-${selectedStripPartId}`,
                              stitchedStrips.map((s) => s.imageDataUrl),
                              `${partName}_homr`,
                              targetPart || null,
                              undefined,
                              stripMeasureCounts
                            );
                          }}
                          className="md3-btn-filled px-3.5 py-2 text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                        >
                          <Music className="w-3.5 h-3.5" />
                          <span>Transcribe Full Part (homr)</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* MuseScore Unpitched Percussion Readout Bar (shown when an unpitched percussion part is selected) */}
                  {(() => {
                    const selectedPart = partsById.get(selectedStripPartId);
                    if (!selectedPart || !getInstrumentTranspositionInfo(selectedPart).isUnpitched) {
                      return null;
                    }
                    const activePresetId =
                      selectedPart.percussionPreset || inferPercussionPresetId(selectedPart);
                    const activePreset = getPercussionPresetById(activePresetId);
                    return (
                      <div className="px-4 py-2.5 border-b border-neutral-800 bg-neutral-900/60 flex flex-wrap items-center justify-between gap-3">
                        <div className="flex flex-wrap items-center gap-2.5 min-w-0">
                          <span className="text-[11px] font-semibold uppercase tracking-wider text-amber-300 whitespace-nowrap shrink-0">
                            MuseScore Percussion Readout
                          </span>
                          <select
                            value={activePreset.id}
                            onChange={(e) =>
                              handleUpdatePartPercussionPreset(
                                selectedPart.staveIndex,
                                e.target.value
                              )
                            }
                            aria-label="MuseScore Percussion Readout Preset"
                            className="bg-black hover:bg-neutral-900 border border-amber-500/45 hover:border-amber-400 focus:border-amber-400 rounded-md px-2 py-1 text-xs font-mono text-amber-200 focus:outline-none cursor-pointer shrink-0"
                          >
                            {PERCUSSION_PRESETS.map((preset) => (
                              <option key={preset.id} value={preset.id}>
                                {preset.label} ({preset.category})
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="text-[11px] font-mono tabular-nums text-neutral-300 truncate">
                          {activePreset.shortLegend} · GM Ch 10 &lt;unpitched&gt;
                        </div>
                      </div>
                    );
                  })()}

                  <div className="p-5 bg-black/80 overflow-y-auto max-h-[780px] space-y-5">
                    {/* Full-Part homr Transcription Result or Error */}
                    {(() => {
                      const partKey = `part-${selectedStripPartId}`;
                      const partResult = homrResultsByKey[partKey];
                      const partErr = homrErrorsByKey[partKey];
                      const activePartMeta = partsById.get(selectedStripPartId);
                      if (!partResult && !partErr) return null;

                      return (
                        <div className="md3-card-elevated p-4 space-y-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="min-w-0">
                              <div className="text-xs font-semibold text-neutral-100">
                                Part MusicXML —{' '}
                                {partResult?.summary.partName ||
                                  activePartMeta?.name ||
                                  'Selected Part'}
                              </div>
                              {partResult && (
                                <div className="text-[11px] font-mono tabular-nums text-neutral-400 mt-0.5">
                                  {partResult.summary.measureCount} measures ·{' '}
                                  {partResult.summary.noteCount} notes ·{' '}
                                  {partResult.summary.restCount} rests · Clef{' '}
                                  {partResult.summary.clefLabel} · Written Key{' '}
                                  {partResult.summary.keyLabel} · Time{' '}
                                  {partResult.summary.timeSignature} · Transpose{' '}
                                  {partResult.summary.transposeLabel}
                                  {partResult.elapsedMs > 0
                                    ? ` · ${(partResult.elapsedMs / 1000).toFixed(1)}s`
                                    : ''}
                                  {(partResult.fallbackSystemsCount || 0) > 0
                                    ? ` · ${partResult.fallbackSystemsCount} tacet system(s) rest-filled`
                                    : ''}
                                </div>
                              )}
                            </div>

                            {partResult && (
                              <div className="flex flex-wrap items-center gap-2 shrink-0">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExpandedXmlKeys((prev) => ({
                                      ...prev,
                                      [partKey]: !prev[partKey],
                                    }))
                                  }
                                  className="md3-btn-outlined px-2.5 py-1 text-[11px] font-medium text-neutral-200 flex items-center gap-1 whitespace-nowrap cursor-pointer"
                                >
                                  <FileCode2 className="w-3 h-3 text-sky-400" />
                                  <span>
                                    {expandedXmlKeys[partKey] ? 'Hide XML' : 'Inspect XML'}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    try {
                                      triggerMidiDownload(
                                        partResult.musicxml,
                                        partResult.filename
                                      );
                                    } catch (err: any) {
                                      setErrorMessage(err?.message || 'Could not export part MIDI.');
                                    }
                                  }}
                                  className="md3-btn-tonal px-2.5 py-1 text-[11px] font-semibold flex items-center gap-1 whitespace-nowrap cursor-pointer"
                                >
                                  <Download className="w-3 h-3" />
                                  <span>Download .mid</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    triggerMusicXmlDownload(
                                      partResult.musicxml,
                                      partResult.filename
                                    )
                                  }
                                  className="md3-btn-filled-emerald px-2.5 py-1 text-[11px] font-semibold flex items-center gap-1 whitespace-nowrap cursor-pointer"
                                >
                                  <Download className="w-3 h-3" />
                                  <span>Download .musicxml</span>
                                </button>
                              </div>
                            )}
                          </div>

                          {partErr && (
                            <div className="text-xs text-rose-300 flex items-start gap-2">
                              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                              <span>{partErr}</span>
                            </div>
                          )}

                          {partResult && partResult.summary.measures.length > 0 && (
                            <EditableMeasureList
                              idPrefix={`s5-${partKey}`}
                              measures={partResult.summary.measures}
                              rhythmCheck={partResult.rhythmCheck}
                              manualEditsCount={partResult.manualEditsCount}
                              maxHeightClass="max-h-56"
                              isTransposing={
                                partResult.summary.transpose.diatonic !== 0 ||
                                partResult.summary.transpose.chromatic !== 0 ||
                                partResult.summary.transpose.octaveChange !== 0
                              }
                              transposeLabel={partResult.summary.transposeLabel}
                              isUnpitched={Boolean(partResult.summary.isUnpitched)}
                              percussionPresetId={partResult.summary.percussionPresetId}
                              onSaveMeasureEdit={(measureNum, editedText) =>
                                handleSaveMeasureTextEdit(partKey, measureNum, editedText)
                              }
                            />
                          )}

                          {partResult && expandedXmlKeys[partKey] && (
                            <pre className="p-3 rounded-lg bg-black border border-neutral-800 text-[11px] font-mono text-neutral-300 max-h-64 overflow-auto whitespace-pre">
                              {partResult.musicxml}
                            </pre>
                          )}
                        </div>
                      );
                    })()}

                    {/* Individual System Strips for Targeted homr Transcription */}
                    {isBuildingStrips ? (
                      <div className="py-16 text-center">
                        <Loader2 className="w-6 h-6 animate-spin text-amber-400 mx-auto mb-2" />
                        <p className="text-xs text-neutral-400">
                          Preparing system strips for homr transcription...
                        </p>
                      </div>
                    ) : stitchedStrips.length > 0 ? (
                      <div className="space-y-4">
                        <div className="flex items-center justify-between text-xs text-neutral-400">
                          <span className="font-semibold text-neutral-300">
                            Individual System Strips ({stitchedStrips.length})
                          </span>
                          <span>Transcribe any single system, the full part, or all parts</span>
                        </div>

                        {stitchedStrips.map((strip, idx) => {
                          const sKey = getStripKey(strip);
                          const pageLayout = pageDividers[strip.pageNumber];
                          const measureCount = Math.max(
                            0,
                            (pageLayout?.verticalDividers?.length ?? 2) - 1
                          );
                          const stripRes = homrResultsByKey[sKey];
                          const stripErr = homrErrorsByKey[sKey];
                          const isReading = Boolean(transcribingKeys[sKey]);
                          const stripPart = partsById.get(strip.staveIndex) || null;

                          return (
                            <div
                              key={`s5-strip-${strip.pageNumber}-${idx}`}
                              className="md3-card-elevated overflow-hidden"
                            >
                              <div className="px-3.5 py-2.5 border-b border-neutral-800 flex flex-wrap items-center justify-between gap-2">
                                <div className="text-xs font-mono tabular-nums text-neutral-300">
                                  <span className="font-semibold text-neutral-100">
                                    System {idx + 1} · Page {strip.pageNumber}
                                  </span>{' '}
                                  · {strip.shortName} · {measureCount} measures · Y[{strip.ymin}–
                                  {strip.ymax}]
                                </div>

                                {isReading ? (
                                  <button
                                    type="button"
                                    onClick={() => void handleCancelOrchestralKey(sKey)}
                                    className="md3-btn-tonal-danger px-2.5 py-1 text-[11px] font-semibold flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                                  >
                                    <Square className="w-3 h-3 fill-current text-rose-300" />
                                    <span>Kill System</span>
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    disabled={isTranscribingAllParts}
                                    onClick={() =>
                                      runHomrTranscription(
                                        sKey,
                                        [strip.imageDataUrl],
                                        `${strip.shortName}_p${strip.pageNumber}`,
                                        stripPart,
                                        undefined,
                                        [Math.max(1, measureCount || 4)]
                                      )
                                    }
                                    className="md3-btn-tonal px-2.5 py-1 text-[11px] font-medium flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-50"
                                  >
                                    <Music className="w-3 h-3 text-amber-300" />
                                    <span>Transcribe System</span>
                                  </button>
                                )}
                              </div>

                              <div className="p-3 bg-black/60">
                                <div className="bg-white rounded-md overflow-hidden border border-neutral-800">
                                  <img
                                    src={strip.imageDataUrl}
                                    alt={`${strip.partName} Page ${strip.pageNumber} System ${idx + 1}`}
                                    referrerPolicy="no-referrer"
                                    className="w-full h-auto block"
                                  />
                                </div>
                              </div>

                              {(stripRes || stripErr) && (
                                <div className="p-3.5 bg-black/90 border-t border-neutral-800 space-y-2.5">
                                  {stripErr && (
                                    <div className="text-xs text-rose-300 flex items-start gap-2">
                                      <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                                      <span>{stripErr}</span>
                                    </div>
                                  )}

                                  {stripRes && (
                                    <>
                                      <div className="flex flex-wrap items-center justify-between gap-2">
                                        <div className="text-[11px] font-mono tabular-nums text-neutral-300">
                                          <span className="text-amber-300 font-semibold">
                                            {stripRes.summary.partName || 'homr MusicXML'}
                                          </span>{' '}
                                          · {stripRes.summary.measureCount} measures ·{' '}
                                          {stripRes.summary.noteCount} notes ·{' '}
                                          {stripRes.summary.restCount} rests · Clef{' '}
                                          {stripRes.summary.clefLabel} · Key{' '}
                                          {stripRes.summary.keyLabel} ·{' '}
                                          {stripRes.summary.transposeLabel}
                                          {stripRes.elapsedMs > 0
                                            ? ` · ${(stripRes.elapsedMs / 1000).toFixed(1)}s`
                                            : ''}
                                          {(stripRes.fallbackSystemsCount || 0) > 0
                                            ? ' · tacet rest-filled'
                                            : ''}
                                        </div>

                                        <div className="flex items-center gap-1.5 shrink-0">
                                          <button
                                            type="button"
                                            onClick={() =>
                                              setExpandedXmlKeys((prev) => ({
                                                ...prev,
                                                [sKey]: !prev[sKey],
                                              }))
                                            }
                                            className="px-2 py-0.5 text-[11px] font-medium text-neutral-300 bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 rounded-xs flex items-center gap-1 cursor-pointer"
                                          >
                                            <FileCode2 className="w-3 h-3 text-sky-400" />
                                            <span>
                                              {expandedXmlKeys[sKey] ? 'Hide XML' : 'XML'}
                                            </span>
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() => {
                                              try {
                                                triggerMidiDownload(
                                                  stripRes.musicxml,
                                                  stripRes.filename
                                                );
                                              } catch (err: any) {
                                                setErrorMessage(
                                                  err?.message || 'Could not export strip MIDI.'
                                                );
                                              }
                                            }}
                                            className="px-2 py-0.5 text-[11px] font-semibold text-amber-200 bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 rounded-xs flex items-center gap-1 cursor-pointer"
                                          >
                                            <Download className="w-3 h-3" />
                                            <span>.mid</span>
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() =>
                                              triggerMusicXmlDownload(
                                                stripRes.musicxml,
                                                stripRes.filename
                                              )
                                            }
                                            className="px-2 py-0.5 text-[11px] font-semibold text-black bg-emerald-400 hover:bg-emerald-300 rounded-xs flex items-center gap-1 cursor-pointer"
                                          >
                                            <Download className="w-3 h-3" />
                                            <span>Download .musicxml</span>
                                          </button>
                                        </div>
                                      </div>

                                      {stripRes.summary.measures.length > 0 && (
                                        <EditableMeasureList
                                          idPrefix={`s5-${sKey}`}
                                          measures={stripRes.summary.measures}
                                          rhythmCheck={stripRes.rhythmCheck}
                                          manualEditsCount={stripRes.manualEditsCount}
                                          maxHeightClass="max-h-40"
                                          isTransposing={
                                            stripRes.summary.transpose.diatonic !== 0 ||
                                            stripRes.summary.transpose.chromatic !== 0 ||
                                            stripRes.summary.transpose.octaveChange !== 0
                                          }
                                          transposeLabel={stripRes.summary.transposeLabel}
                                          isUnpitched={Boolean(stripRes.summary.isUnpitched)}
                                          percussionPresetId={stripRes.summary.percussionPresetId}
                                          onSaveMeasureEdit={(measureNum, editedText) =>
                                            handleSaveMeasureTextEdit(sKey, measureNum, editedText)
                                          }
                                        />
                                      )}

                                      {expandedXmlKeys[sKey] && (
                                        <pre className="p-2.5 rounded-md bg-neutral-950 border border-neutral-800 text-[11px] font-mono text-neutral-300 max-h-56 overflow-auto whitespace-pre">
                                          {stripRes.musicxml}
                                        </pre>
                                      )}
                                    </>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <div className="py-16 text-center">
                        <p className="text-sm text-neutral-400">
                          No slices are currently assigned to this instrument part. Adjust or assign a slice in Step 2 (Horizontal Staves).
                        </p>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </>
        )}
        </div>
      </main>

      {showPwaInstallGuide && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
          <div className="md3-dialog w-full max-w-lg p-6">
            <div className="flex items-start justify-between gap-4 border-b border-neutral-800/80 pb-4">
              <div>
                <span className="inline-flex items-center gap-1.5 rounded-md border border-indigo-500/30 bg-indigo-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-indigo-300">
                  Chrome Desktop App &amp; .ptra Handler
                </span>
                <h3 className="mt-1.5 text-base font-semibold text-neutral-100">
                  Install Partitura as a Chrome PWA
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowPwaInstallGuide(false)}
                className="rounded-lg border border-neutral-800 bg-neutral-900/70 px-2.5 py-1 text-xs text-neutral-400 hover:border-neutral-700 hover:text-neutral-200"
              >
                Close
              </button>
            </div>

            <div className="mt-4 space-y-3 text-xs leading-relaxed text-neutral-300">
              <div className="rounded-xl border border-neutral-800/90 bg-neutral-900/60 p-3.5">
                <p className="font-semibold text-neutral-100">
                  1. Open Partitura in a standalone Chrome tab
                </p>
                <p className="mt-1 text-neutral-400">
                  Chrome blocks PWA installation inside embedded preview frames. Open the live app URL directly in a full Chrome tab:
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <input
                    ref={pwaUrlInputRef}
                    type="text"
                    readOnly
                    aria-label="Partitura Live App URL"
                    value={
                      window.location.origin.includes('run.app')
                        ? window.location.origin.replace('//ais-pre-', '//ais-dev-')
                        : 'https://ais-dev-ym3gwjqiiakobej6l5rnln-905127664448.us-east1.run.app'
                    }
                    onClick={(e) => e.currentTarget.select()}
                    onFocus={(e) => e.currentTarget.select()}
                    className="min-w-0 flex-1 rounded-lg border border-neutral-800 bg-neutral-950 px-2.5 py-1.5 font-mono text-[11px] text-indigo-300 focus:border-indigo-500/60 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      const targetUrl = window.location.origin.includes('run.app')
                        ? window.location.origin.replace('//ais-pre-', '//ais-dev-')
                        : 'https://ais-dev-ym3gwjqiiakobej6l5rnln-905127664448.us-east1.run.app';
                      let copied = false;
                      try {
                        if (pwaUrlInputRef.current) {
                          pwaUrlInputRef.current.focus();
                          pwaUrlInputRef.current.select();
                          pwaUrlInputRef.current.setSelectionRange(0, targetUrl.length);
                          copied = document.execCommand('copy');
                        }
                      } catch {
                        // fallback below
                      }
                      if (!copied) {
                        try {
                          const temp = document.createElement('textarea');
                          temp.value = targetUrl;
                          temp.style.position = 'fixed';
                          temp.style.opacity = '0';
                          document.body.appendChild(temp);
                          temp.focus();
                          temp.select();
                          document.execCommand('copy');
                          document.body.removeChild(temp);
                        } catch {
                          // ignore
                        }
                      }
                      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                        navigator.clipboard.writeText(targetUrl).catch(() => {});
                      }
                      setPwaUrlCopied(true);
                      window.setTimeout(() => setPwaUrlCopied(false), 2500);
                    }}
                    className={`shrink-0 rounded-lg border px-3 py-1.5 text-[11px] font-medium transition-colors cursor-pointer ${
                      pwaUrlCopied
                        ? 'border-emerald-500/50 bg-emerald-500/20 text-emerald-200'
                        : 'border-indigo-500/40 bg-indigo-500/15 text-indigo-200 hover:bg-indigo-500/25'
                    }`}
                  >
                    {pwaUrlCopied ? 'Copied!' : 'Copy URL'}
                  </button>
                  <a
                    href={
                      window.location.origin.includes('run.app')
                        ? window.location.origin.replace('//ais-pre-', '//ais-dev-')
                        : 'https://ais-dev-ym3gwjqiiakobej6l5rnln-905127664448.us-east1.run.app'
                    }
                    target="_blank"
                    rel="noopener noreferrer"
                    className="shrink-0 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-[11px] font-medium text-amber-200 hover:bg-amber-500/25 transition-colors"
                  >
                    Open Tab ↗
                  </a>
                </div>
              </div>

              <div className="rounded-xl border border-neutral-800/90 bg-neutral-900/60 p-3.5">
                <p className="font-semibold text-neutral-100">
                  2. Click Chrome&apos;s Install Icon or Menu
                </p>
                <ul className="mt-1.5 list-disc space-y-1 pl-4 text-neutral-400">
                  <li>
                    <strong className="text-neutral-200">Address Bar:</strong> Click the <strong className="text-indigo-300">Install Partitura</strong> icon (monitor with a down-arrow) on the right side of Chrome&apos;s address bar, or click <strong className="text-indigo-300">Install App (Double-Click .ptra)</strong> in Partitura&apos;s top header.
                  </li>
                  <li>
                    <strong className="text-neutral-200">Chrome Menu (⋮):</strong> Click the top-right <strong className="text-neutral-200">⋮</strong> menu &rarr; <strong className="text-neutral-200">Cast, save, and share</strong> &rarr; <strong className="text-indigo-300">Install page as app...</strong>
                  </li>
                </ul>
              </div>

              <div className="rounded-xl border border-neutral-800/90 bg-neutral-900/60 p-3.5">
                <p className="font-semibold text-neutral-100">
                  3. Double-Click any <code className="text-indigo-300">.ptra</code> file on your computer
                </p>
                <p className="mt-1 text-neutral-400">
                  Once installed, Chrome registers Partitura as your system handler for <code className="text-neutral-200">.ptra</code> archives. Double-clicking a <code className="text-neutral-200">.ptra</code> file in Finder or Windows Explorer will launch Partitura and load your score automatically.
                </p>
              </div>
            </div>

            <div className="mt-5 flex items-center justify-end gap-2">
              {deferredPwaPrompt && (
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      await deferredPwaPrompt.prompt();
                      await deferredPwaPrompt.userChoice;
                      setDeferredPwaPrompt(null);
                      setShowPwaInstallGuide(false);
                    } catch {
                      // ignore
                    }
                  }}
                  className="rounded-lg border border-indigo-500/50 bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
                >
                  Prompt Chrome Install Now
                </button>
              )}
              <button
                type="button"
                onClick={() => setShowPwaInstallGuide(false)}
                className="rounded-lg border border-neutral-700 bg-neutral-800 px-3.5 py-1.5 text-xs font-medium text-neutral-200 hover:bg-neutral-700"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      <StudioAssistantDrawer
        isOpen={isStudioDeskOpen}
        onClose={() => setIsStudioDeskOpen(false)}
        contextSnapshot={studioDeskContextSnapshot}
        contextSummaryLine={studioDeskContextSummaryLine}
        onExecuteActions={handleExecuteAssistantActions}
      />
    </div>
  );
}

export default App;

