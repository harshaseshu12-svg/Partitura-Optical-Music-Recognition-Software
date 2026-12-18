/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Hybrid Cloud (Firebase Firestore) + Browser-local (IndexedDB) project persistence for Partitura.
 * - When signed out, projects save and load directly from browser IndexedDB.
 * - When signed in with a Google Account, projects save locally (caching the binary PDF blob and page renders)
 *   AND sync structured project metadata + per-part MusicXML transcriptions to Firestore under the user's UID.
 * - Cloud-only projects opened on a second device restore all identified instrument parts and transcribed
 *   MusicXML immediately for measure editing, audio playback, and MusicXML/MIDI/ZIP export.
 */

import {
  collection,
  doc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  Timestamp,
} from 'firebase/firestore';
import { auth, db, handleFirestoreError, OperationType } from './firebase';
import { summarizeMusicXml } from './musicXmlSummary';

const DB_NAME = 'partitura_projects_v1';
const DB_VERSION = 1;
const ORCHESTRAL_STORE = 'orchestral_projects';
const SOLO_STORE = 'solo_drafts';
const SOLO_DRAFT_KEY = 'active_solo_draft';

// Strict validation constants synchronized verbatim with firebase-blueprint.json & firestore.rules
const ID_REGEX = /^[a-zA-Z0-9_\-]+$/;
const ID_MAX_LEN = 128;
const TITLE_MAX_LEN = 200;
const COMPOSER_MAX_LEN = 200;
const ENSEMBLE_MAX_LEN = 120;
const KEY_SIG_MAX_LEN = 60;
const TIME_SIG_MAX_LEN = 32;
const FILENAME_MAX_LEN = 255;
const PART_NAME_MAX_LEN = 160;
const SHORT_NAME_MAX_LEN = 60;
const TRANSPOSITION_MAX_LEN = 80;
const PERCUSSION_PRESET_MAX_LEN = 60;
const MUSICXML_MAX_LEN = 450000;

const VALID_STAGES = new Set([
  'stage0_preprocess',
  'stage1_identify',
  'stage2_horizontal',
  'stage2_vertical',
  'stage3_strips',
  'stage5_homr',
]);

const VALID_SECTIONS = new Set([
  'Woodwinds',
  'Brass',
  'Percussion',
  'Strings',
  'Keyboards',
  'Vocal',
  'Other',
]);

const VALID_CLEFS = new Set(['treble', 'bass', 'alto', 'tenor', 'percussion']);

function sanitizeId(raw: string, fallbackPrefix = 'id'): string {
  const cleaned = String(raw || '')
    .replace(/[^a-zA-Z0-9_\-]/g, '-')
    .slice(0, ID_MAX_LEN);
  if (cleaned.length >= 1 && ID_REGEX.test(cleaned)) {
    return cleaned;
  }
  return `${fallbackPrefix}-${Date.now()}`;
}

function clampString(raw: unknown, fallback: string, maxLen: number): string {
  const trimmed = String(raw ?? '').trim();
  const nonEmpty = trimmed.length > 0 ? trimmed : fallback;
  return nonEmpty.slice(0, maxLen);
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export interface SavedOrchestralProjectSummary {
  id: string;
  title: string;
  composer: string;
  fileName: string;
  fileSize: number;
  pageCount: number;
  partsCount: number;
  transcribedPartsCount: number;
  activeStage: string;
  updatedAt: number;
  createdAt: number;
  storageSource?: 'local' | 'cloud' | 'synced';
}

export interface SavedOrchestralProjectRecord extends SavedOrchestralProjectSummary {
  fileType: string;
  fileBlob: Blob | null;
  cloudOnly?: boolean;
  primaryMusicPage: number;
  includedPages?: number[];
  stage2PageNum: number;
  scoreConcertFifths: number;
  stitchAllPages: boolean;
  selectedStripPartId: number;
  analysisResult: any;
  renderedPageSnapshot: {
    pageNumber: number;
    pageCount: number;
    width: number;
    height: number;
    fullPageImage: string;
    aiScanImage: string;
    leftMarginLines: any[];
    detectedStaveBands: any[];
    detectedVerticalDividers: number[];
    detectedSystemLeftX: number;
    detectedStaveHeaders?: any[];
    detectedHasTimeSignature?: boolean;
    pdfMeta: any;
  } | null;
  pageDividers: Record<number, any>;
  customBarlinesByStripKey: Record<string, number[]>;
  homrResultsByKey: Record<string, any>;
}

export interface SavedSoloDraftRecord {
  id: string;
  pages: any[];
  selectedPageId: string | null;
  detectTitle: boolean;
  largePage: boolean;
  metronomeBpm: string;
  tempoBpm: string;
  runRhythmCheck: boolean;
  result: any | null;
  activePartIdx: number;
  updatedAt: number;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      return reject(new Error('IndexedDB is unavailable in this browser.'));
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const idb = req.result;
      if (!idb.objectStoreNames.contains(ORCHESTRAL_STORE)) {
        const store = idb.createObjectStore(ORCHESTRAL_STORE, { keyPath: 'id' });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
      if (!idb.objectStoreNames.contains(SOLO_STORE)) {
        idb.createObjectStore(SOLO_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open local project database.'));
  });
}

async function saveLocalOrchestralProject(record: SavedOrchestralProjectRecord): Promise<void> {
  const idb = await openDb();
  return new Promise((resolve, reject) => {
    const tx = idb.transaction(ORCHESTRAL_STORE, 'readwrite');
    tx.objectStore(ORCHESTRAL_STORE).put(record);
    tx.oncomplete = () => {
      idb.close();
      resolve();
    };
    tx.onerror = () => {
      idb.close();
      reject(tx.error || new Error('Failed to save orchestral project locally.'));
    };
  });
}

async function loadLocalOrchestralProject(
  id: string
): Promise<SavedOrchestralProjectRecord | null> {
  try {
    const idb = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = idb.transaction(ORCHESTRAL_STORE, 'readonly');
      const req = tx.objectStore(ORCHESTRAL_STORE).get(id);
      req.onsuccess = () => {
        idb.close();
        resolve((req.result as SavedOrchestralProjectRecord) || null);
      };
      req.onerror = () => {
        idb.close();
        reject(req.error || new Error('Failed to load local project.'));
      };
    });
  } catch {
    return null;
  }
}

async function listLocalOrchestralProjectSummaries(): Promise<SavedOrchestralProjectSummary[]> {
  try {
    const idb = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = idb.transaction(ORCHESTRAL_STORE, 'readonly');
      const req = tx.objectStore(ORCHESTRAL_STORE).getAll();
      req.onsuccess = () => {
        idb.close();
        const rows = (req.result || []) as SavedOrchestralProjectRecord[];
        const summaries: SavedOrchestralProjectSummary[] = rows
          .map((r) => ({
            id: r.id,
            title: r.title,
            composer: r.composer,
            fileName: r.fileName,
            fileSize: r.fileSize,
            pageCount: r.pageCount,
            partsCount: r.partsCount,
            transcribedPartsCount: r.transcribedPartsCount,
            activeStage: r.activeStage,
            updatedAt: r.updatedAt,
            createdAt: r.createdAt,
            storageSource: 'local' as const,
          }))
          .sort((a, b) => b.updatedAt - a.updatedAt);
        resolve(summaries);
      };
      req.onerror = () => {
        idb.close();
        reject(req.error || new Error('Failed to read local projects.'));
      };
    });
  } catch {
    return [];
  }
}

function timestampToMs(val: unknown, fallbackMs: number): number {
  if (val instanceof Timestamp) {
    return val.toMillis();
  }
  if (val && typeof (val as any).toMillis === 'function') {
    return (val as any).toMillis();
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val;
  }
  return fallbackMs;
}

/**
 * Queries `/projects` scoped to `ownerId == uid` and `projectId == safeProjectId`.
 * Using an owner-scoped query instead of a raw `getDoc()` on a potentially non-existent
 * document path avoids Firestore `allow get` null-resource rejections (`resource == null`)
 * when checking whether a newly created or local-only project exists in the cloud.
 */
async function findOwnedCloudProject(
  uid: string,
  safeProjectId: string
): Promise<{ exists: boolean; data: Record<string, any> | null }> {
  const pathForList = 'projects';
  try {
    const q = query(
      collection(db, pathForList),
      where('ownerId', '==', uid),
      where('projectId', '==', safeProjectId),
      limit(1)
    );
    const snap = await getDocs(q);
    if (snap.empty) {
      return { exists: false, data: null };
    }
    return { exists: true, data: snap.docs[0].data() };
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, pathForList);
  }
}

/**
 * Syncs a project record to Firestore (/projects/{projectId} and /projects/{projectId}/transcriptions/{transcriptionId})
 * when the user is authenticated with a verified Google Account.
 */
export async function syncOrchestralProjectToCloud(
  record: SavedOrchestralProjectRecord
): Promise<boolean> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) {
    return false;
  }

  const uid = user.uid;
  const safeProjectId = sanitizeId(record.id, 'proj');
  const projectPath = `projects/${safeProjectId}`;
  const projectRef = doc(db, 'projects', safeProjectId);

  const stage = VALID_STAGES.has(record.activeStage) ? record.activeStage : 'stage0_preprocess';
  const analysis = record.analysisResult || {};
  const parts: any[] = Array.isArray(analysis.parts) ? analysis.parts : [];

  const mutableProjectFields = {
    title: clampString(record.title || analysis.title, 'Untitled Orchestral Score', TITLE_MAX_LEN),
    composer: clampString(record.composer || analysis.composer, 'Unknown Composer', COMPOSER_MAX_LEN),
    ensembleType: clampString(analysis.ensembleType, 'Orchestra', ENSEMBLE_MAX_LEN),
    keySignature: clampString(analysis.keySignature, 'C Major', KEY_SIG_MAX_LEN),
    timeSignature: clampString(analysis.timeSignature, '4/4', TIME_SIG_MAX_LEN),
    fileName: clampString(record.fileName, 'score.pdf', FILENAME_MAX_LEN),
    fileSize: clampInt(record.fileSize, 0, 500000000, 0),
    pageCount: clampInt(record.pageCount || analysis.pageCount, 1, 2000, 1),
    partsCount: clampInt(parts.length || record.partsCount, 0, 128, 0),
    transcribedPartsCount: clampInt(record.transcribedPartsCount, 0, 128, 0),
    activeStage: stage,
    primaryMusicPage: clampInt(record.primaryMusicPage, 1, 2000, 1),
    stage2PageNum: clampInt(record.stage2PageNum, 1, 2000, 1),
    scoreConcertFifths: clampInt(record.scoreConcertFifths, -7, 7, 0),
    stitchAllPages: Boolean(record.stitchAllPages),
    selectedStripPartId: clampInt(record.selectedStripPartId, 1, 256, 1),
    updatedAt: serverTimestamp(),
  };

  const { exists: projectExists } = await findOwnedCloudProject(uid, safeProjectId);

  try {
    if (!projectExists) {
      await setDoc(projectRef, {
        projectId: safeProjectId,
        ownerId: uid,
        ...mutableProjectFields,
        createdAt: serverTimestamp(),
      });
    } else {
      await updateDoc(projectRef, mutableProjectFields);
    }
  } catch (error) {
    handleFirestoreError(
      error,
      projectExists ? OperationType.UPDATE : OperationType.CREATE,
      projectPath
    );
  }

  // Sync each identified part and its MusicXML transcription to /projects/{projectId}/transcriptions/{transcriptionId}
  const transcriptionsPath = `projects/${safeProjectId}/transcriptions`;
  const existingTranscriptions = new Map<string, Record<string, any>>();
  try {
    const existingSnap = await getDocs(
      query(
        collection(db, transcriptionsPath),
        where('ownerId', '==', uid),
        limit(128)
      )
    );
    existingSnap.forEach((docSnap) => {
      existingTranscriptions.set(docSnap.id, docSnap.data());
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, transcriptionsPath);
  }

  const batch = writeBatch(db);
  let batchOpsCount = 0;

  for (const part of parts.slice(0, 128)) {
    const staveIndex = clampInt(part.staveIndex, 1, 256, 1);
    const partKey = `part-${staveIndex}`;
    const transcriptionId = sanitizeId(partKey, `part-${staveIndex}`);
    const homrEntry = record.homrResultsByKey?.[partKey];

    const section = VALID_SECTIONS.has(part.section) ? part.section : 'Other';
    const clef = VALID_CLEFS.has(part.clef) ? part.clef : 'treble';
    const musicxmlStr = String(homrEntry?.musicxml || '').slice(0, MUSICXML_MAX_LEN);
    const rawMusicxmlStr = String(homrEntry?.rawMusicxml || musicxmlStr).slice(0, MUSICXML_MAX_LEN);

    const mutablePartFields = {
      staveIndex,
      partName: clampString(part.name, `Part ${staveIndex}`, PART_NAME_MAX_LEN),
      shortName: clampString(part.shortName, `P.${staveIndex}`, SHORT_NAME_MAX_LEN),
      section,
      clef,
      transposition: clampString(part.transposition, 'C (Concert Pitch)', TRANSPOSITION_MAX_LEN),
      percussionPreset: clampString(part.percussionPreset || 'none', 'none', PERCUSSION_PRESET_MAX_LEN),
      filename: clampString(
        homrEntry?.filename || `${part.shortName || `Part_${staveIndex}`}.musicxml`,
        `Part_${staveIndex}.musicxml`,
        FILENAME_MAX_LEN
      ),
      musicxml: musicxmlStr,
      rawMusicxml: rawMusicxmlStr,
      pagesProcessed: clampInt(homrEntry?.pagesProcessed, 0, 2000, 0),
      manualEditsCount: clampInt(homrEntry?.manualEditsCount, 0, 100000, 0),
      updatedAt: serverTimestamp(),
    };

    const transRef = doc(db, transcriptionsPath, transcriptionId);
    const prevDoc = existingTranscriptions.get(transcriptionId);

    if (!prevDoc) {
      batch.set(transRef, {
        transcriptionId,
        projectId: safeProjectId,
        ownerId: uid,
        ...mutablePartFields,
        createdAt: serverTimestamp(),
      });
      batchOpsCount++;
    } else {
      // Skip no-op writes if nothing on this part changed
      const isUnchanged =
        prevDoc.partName === mutablePartFields.partName &&
        prevDoc.shortName === mutablePartFields.shortName &&
        prevDoc.section === mutablePartFields.section &&
        prevDoc.clef === mutablePartFields.clef &&
        prevDoc.transposition === mutablePartFields.transposition &&
        prevDoc.percussionPreset === mutablePartFields.percussionPreset &&
        prevDoc.musicxml === mutablePartFields.musicxml &&
        prevDoc.rawMusicxml === mutablePartFields.rawMusicxml &&
        prevDoc.manualEditsCount === mutablePartFields.manualEditsCount;

      if (!isUnchanged) {
        batch.update(transRef, mutablePartFields);
        batchOpsCount++;
      }
    }
  }

  if (batchOpsCount > 0) {
    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, transcriptionsPath);
    }
  }

  return true;
}

/**
 * Saves an Orchestral project locally in IndexedDB
 * and automatically syncs to Firebase Firestore if the user is signed in.
 */
export async function saveOrchestralProject(
  record: SavedOrchestralProjectRecord
): Promise<{ savedLocal: boolean; savedCloud: boolean }> {
  let savedLocal = false;
  let savedCloud = false;

  try {
    await saveLocalOrchestralProject(record);
    savedLocal = true;
  } catch (e) {
    console.warn('Local IndexedDB save failed:', e);
  }

  if (auth.currentUser && auth.currentUser.emailVerified) {
    try {
      savedCloud = await syncOrchestralProjectToCloud(record);
    } catch (e) {
      console.warn('Cloud Firestore sync failed; local browser save preserved:', e);
      if (!savedLocal) {
        throw e;
      }
    }
  }

  if (!savedLocal && !savedCloud) {
    throw new Error('Failed to save orchestral project to browser or cloud storage.');
  }

  return { savedLocal, savedCloud };
}

/**
 * Lists all saved orchestral project summaries.
 * When signed in, merges Google Cloud projects from Firestore with local browser projects.
 * When signed out, returns local browser projects from IndexedDB.
 */
export async function listOrchestralProjectSummaries(): Promise<SavedOrchestralProjectSummary[]> {
  const localList = await listLocalOrchestralProjectSummaries();
  const byId = new Map<string, SavedOrchestralProjectSummary>();
  for (const item of localList) {
    byId.set(item.id, { ...item, storageSource: 'local' });
  }

  const user = auth.currentUser;
  if (user) {
    const uid = user.uid;
    const pathForList = 'projects';
    try {
      const q = query(
        collection(db, pathForList),
        where('ownerId', '==', uid),
        limit(50)
      );
      const snap = await getDocs(q);
      snap.forEach((docSnap) => {
        const d = docSnap.data();
        const nowMs = Date.now();
        const updatedAt = timestampToMs(d.updatedAt, nowMs);
        const createdAt = timestampToMs(d.createdAt, updatedAt);
        const existingLocal = byId.get(docSnap.id);

        const cloudSummary: SavedOrchestralProjectSummary = {
          id: docSnap.id,
          title: String(d.title || 'Untitled Orchestral Score'),
          composer: String(d.composer || 'Unknown Composer'),
          fileName: String(d.fileName || 'score.pdf'),
          fileSize: Number(d.fileSize) || 0,
          pageCount: Number(d.pageCount) || 1,
          partsCount: Number(d.partsCount) || 0,
          transcribedPartsCount: Number(d.transcribedPartsCount) || 0,
          activeStage: String(d.activeStage || 'stage5_homr'),
          updatedAt: existingLocal ? Math.max(existingLocal.updatedAt, updatedAt) : updatedAt,
          createdAt: existingLocal ? Math.min(existingLocal.createdAt, createdAt) : createdAt,
          storageSource: existingLocal ? 'synced' : 'cloud',
        };
        byId.set(docSnap.id, cloudSummary);
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, pathForList);
    }
  }

  return Array.from(byId.values()).sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Loads an Orchestral project by ID from local IndexedDB and/or Firebase Firestore.
 */
export async function loadOrchestralProject(
  id: string
): Promise<SavedOrchestralProjectRecord | null> {
  const safeId = sanitizeId(id, 'proj');
  const localRecord = await loadLocalOrchestralProject(safeId);

  const user = auth.currentUser;
  if (!user) {
    return localRecord;
  }

  const uid = user.uid;
  let cloudDocData: Record<string, any> | null = null;

  try {
    const found = await findOwnedCloudProject(uid, safeId);
    if (found.exists && found.data) {
      cloudDocData = found.data;
    }
  } catch {
    // Document may be local-only and not yet synced to Firestore
  }

  if (!cloudDocData) {
    return localRecord;
  }

  // Load cloud transcriptions subcollection
  const transcriptionsPath = `projects/${safeId}/transcriptions`;
  const cloudParts: any[] = [];
  const cloudHomrResults: Record<string, any> = {};

  try {
    const transSnap = await getDocs(
      query(
        collection(db, transcriptionsPath),
        where('ownerId', '==', uid),
        limit(128)
      )
    );
    transSnap.forEach((tDoc) => {
      const td = tDoc.data();
      const staveIndex = Number(td.staveIndex) || 1;
      const preset = td.percussionPreset && td.percussionPreset !== 'none' ? td.percussionPreset : undefined;
      cloudParts.push({
        staveIndex,
        name: String(td.partName || `Part ${staveIndex}`),
        shortName: String(td.shortName || `P.${staveIndex}`),
        section: td.section || 'Other',
        clef: td.clef || 'treble',
        transposition: String(td.transposition || 'C (Concert Pitch)'),
        percussionPreset: preset,
        box_2d: [0, 0, 100, 100] as [number, number, number, number],
      });

      const xml = String(td.musicxml || '');
      if (xml.trim().length > 0) {
        const partKey = `part-${staveIndex}`;
        cloudHomrResults[partKey] = {
          filename: String(td.filename || `${td.shortName || `Part_${staveIndex}`}.musicxml`),
          rawMusicxml: String(td.rawMusicxml || xml),
          musicxml: xml,
          partId: staveIndex,
          pagesProcessed: Number(td.pagesProcessed) || 1,
          elapsedMs: 0,
          fallbackSystemsCount: 0,
          manualEditsCount: Number(td.manualEditsCount) || 0,
          summary: summarizeMusicXml(xml, 0, preset),
        };
      }
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, transcriptionsPath);
  }

  cloudParts.sort((a, b) => a.staveIndex - b.staveIndex);

  if (localRecord) {
    // Merge cloud transcriptions and updated metadata with the local PDF blob snapshot
    const mergedHomr = {
      ...localRecord.homrResultsByKey,
      ...cloudHomrResults,
    };
    const mergedParts =
      Array.isArray(localRecord.analysisResult?.parts) && localRecord.analysisResult.parts.length > 0
        ? localRecord.analysisResult.parts.map((lp: any) => {
            const cp = cloudParts.find((c) => c.staveIndex === lp.staveIndex);
            return cp
              ? {
                  ...lp,
                  name: cp.name,
                  shortName: cp.shortName,
                  section: cp.section,
                  clef: cp.clef,
                  transposition: cp.transposition,
                  percussionPreset: cp.percussionPreset ?? lp.percussionPreset,
                }
              : lp;
          })
        : cloudParts;

    return {
      ...localRecord,
      title: String(cloudDocData.title || localRecord.title),
      composer: String(cloudDocData.composer || localRecord.composer),
      scoreConcertFifths:
        typeof cloudDocData.scoreConcertFifths === 'number'
          ? cloudDocData.scoreConcertFifths
          : localRecord.scoreConcertFifths,
      analysisResult: {
        ...localRecord.analysisResult,
        title: String(cloudDocData.title || localRecord.analysisResult?.title || localRecord.title),
        composer: String(
          cloudDocData.composer || localRecord.analysisResult?.composer || localRecord.composer
        ),
        parts: mergedParts,
      },
      homrResultsByKey: mergedHomr,
      storageSource: 'synced',
    };
  }

  // Cloud-only record (opened on a different browser/computer without local PDF blob)
  const nowMs = Date.now();
  const updatedAt = timestampToMs(cloudDocData.updatedAt, nowMs);
  const createdAt = timestampToMs(cloudDocData.createdAt, updatedAt);
  const pageCount = Number(cloudDocData.pageCount) || 1;
  const primaryMusicPage = Number(cloudDocData.primaryMusicPage) || 1;

  return {
    id: safeId,
    title: String(cloudDocData.title || 'Untitled Orchestral Score'),
    composer: String(cloudDocData.composer || 'Unknown Composer'),
    fileName: String(cloudDocData.fileName || 'score.pdf'),
    fileSize: Number(cloudDocData.fileSize) || 0,
    fileType: 'application/pdf',
    fileBlob: null,
    cloudOnly: true,
    pageCount,
    partsCount: cloudParts.length || Number(cloudDocData.partsCount) || 0,
    transcribedPartsCount: Object.keys(cloudHomrResults).length,
    activeStage: 'stage5_homr',
    primaryMusicPage,
    includedPages: Array.from({ length: pageCount }, (_, idx) => idx + 1),
    stage2PageNum: Number(cloudDocData.stage2PageNum) || primaryMusicPage,
    scoreConcertFifths: Number(cloudDocData.scoreConcertFifths) || 0,
    stitchAllPages: Boolean(cloudDocData.stitchAllPages ?? true),
    selectedStripPartId: Number(cloudDocData.selectedStripPartId) || cloudParts[0]?.staveIndex || 1,
    analysisResult: {
      title: String(cloudDocData.title || 'Untitled Orchestral Score'),
      composer: String(cloudDocData.composer || 'Unknown Composer'),
      ensembleType: String(cloudDocData.ensembleType || 'Orchestra'),
      keySignature: String(cloudDocData.keySignature || 'C Major'),
      timeSignature: String(cloudDocData.timeSignature || '4/4'),
      pageNumber: primaryMusicPage,
      pageCount,
      partsCount: cloudParts.length,
      parts: cloudParts,
    },
    renderedPageSnapshot: null,
    pageDividers: {},
    customBarlinesByStripKey: {},
    homrResultsByKey: cloudHomrResults,
    createdAt,
    updatedAt,
    storageSource: 'cloud',
  };
}

/**
 * Uploads all browser-local projects in IndexedDB to the signed-in user's Google Cloud Firestore account.
 */
export async function syncAllLocalProjectsToCloud(): Promise<number> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return 0;

  const localSummaries = await listLocalOrchestralProjectSummaries();
  let syncedCount = 0;
  for (const summary of localSummaries) {
    const fullRecord = await loadLocalOrchestralProject(summary.id);
    if (fullRecord) {
      try {
        const ok = await syncOrchestralProjectToCloud(fullRecord);
        if (ok) syncedCount++;
      } catch (e) {
        console.warn(`Could not sync project ${summary.id} to cloud:`, e);
      }
    }
  }
  return syncedCount;
}

export async function deleteOrchestralProject(id: string): Promise<void> {
  const safeId = sanitizeId(id, 'proj');

  // Delete from local IndexedDB if present
  try {
    const idb = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = idb.transaction(ORCHESTRAL_STORE, 'readwrite');
      tx.objectStore(ORCHESTRAL_STORE).delete(safeId);
      tx.oncomplete = () => {
        idb.close();
        resolve();
      };
      tx.onerror = () => {
        idb.close();
        reject(tx.error || new Error('Failed to delete local project.'));
      };
    });
  } catch {
    // Ignore local IndexedDB errors if unavailable
  }

  // Delete from Firestore if user is signed in and owns the project
  const user = auth.currentUser;
  if (user && user.emailVerified) {
    const uid = user.uid;
    const projectPath = `projects/${safeId}`;
    const transcriptionsPath = `projects/${safeId}/transcriptions`;
    try {
      const found = await findOwnedCloudProject(uid, safeId);
      if (found.exists) {
        const projectRef = doc(db, 'projects', safeId);
        const transSnap = await getDocs(
          query(
            collection(db, transcriptionsPath),
            where('ownerId', '==', uid),
            limit(128)
          )
        );
        const batch = writeBatch(db);
        transSnap.forEach((tDoc) => {
          batch.delete(tDoc.ref);
        });
        batch.delete(projectRef);
        await batch.commit();
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, projectPath);
    }
  }
}

export async function saveSoloDraft(draft: Omit<SavedSoloDraftRecord, 'id'>): Promise<void> {
  const idb = await openDb();
  return new Promise((resolve, reject) => {
    const tx = idb.transaction(SOLO_STORE, 'readwrite');
    tx.objectStore(SOLO_STORE).put({ id: SOLO_DRAFT_KEY, ...draft });
    tx.oncomplete = () => {
      idb.close();
      resolve();
    };
    tx.onerror = () => {
      idb.close();
      reject(tx.error || new Error('Failed to save Solo workspace draft.'));
    };
  });
}

export async function loadSoloDraft(): Promise<SavedSoloDraftRecord | null> {
  const idb = await openDb();
  return new Promise((resolve, reject) => {
    const tx = idb.transaction(SOLO_STORE, 'readonly');
    const req = tx.objectStore(SOLO_STORE).get(SOLO_DRAFT_KEY);
    req.onsuccess = () => {
      idb.close();
      resolve((req.result as SavedSoloDraftRecord) || null);
    };
    req.onerror = () => {
      idb.close();
      reject(req.error || new Error('Failed to load Solo workspace draft.'));
    };
  });
}

export async function clearSoloDraft(): Promise<void> {
  const idb = await openDb();
  return new Promise((resolve, reject) => {
    const tx = idb.transaction(SOLO_STORE, 'readwrite');
    tx.objectStore(SOLO_STORE).delete(SOLO_DRAFT_KEY);
    tx.oncomplete = () => {
      idb.close();
      resolve();
    };
    tx.onerror = () => {
      idb.close();
      reject(tx.error || new Error('Failed to clear Solo workspace draft.'));
    };
  });
}
