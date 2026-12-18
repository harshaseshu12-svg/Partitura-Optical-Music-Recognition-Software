/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
  RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { readFileSync } from 'node:fs';
import { doc, setDoc, updateDoc, getDocs, collection, query, where, serverTimestamp } from 'firebase/firestore';

export async function runDirtyDozenSecurityAudit(testEnv: RulesTestEnvironment) {
  const validProjectPayload = (overrides: Record<string, unknown> = {}) => ({
    projectId: 'proj_1',
    ownerId: 'user_A',
    title: 'Symphony No. 5',
    composer: 'Ludwig van Beethoven',
    ensembleType: 'Full Orchestra',
    keySignature: 'C Minor',
    timeSignature: '2/4',
    fileName: 'beethoven5.pdf',
    fileSize: 2048576,
    pageCount: 12,
    partsCount: 16,
    transcribedPartsCount: 2,
    activeStage: 'stage5_homr',
    primaryMusicPage: 1,
    stage2PageNum: 1,
    scoreConcertFifths: -3,
    stitchAllPages: true,
    selectedStripPartId: 1,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    ...overrides,
  });

  const userADb = testEnv
    .authenticatedContext('user_A', { email: 'usera@example.com', email_verified: true })
    .firestore();

  const unverifiedUserADb = testEnv
    .authenticatedContext('user_A', { email: 'usera@example.com', email_verified: false })
    .firestore();

  const userBDb = testEnv
    .authenticatedContext('user_B', { email: 'userb@example.com', email_verified: true })
    .firestore();

  // Dirty Dozen #1: Identity Spoofing on Project Create
  await assertFails(
    setDoc(doc(userADb, 'projects', 'proj_1'), validProjectPayload({ ownerId: 'user_B' }))
  );

  // Dirty Dozen #2: Unverified Email Write
  await assertFails(
    setDoc(doc(unverifiedUserADb, 'projects', 'proj_1'), validProjectPayload())
  );

  // Dirty Dozen #3: Shadow Field Injection on Create
  await assertFails(
    setDoc(doc(userADb, 'projects', 'proj_1'), validProjectPayload({ isAdmin: true }))
  );

  // Dirty Dozen #4: Path Variable Mismatch / ID Poisoning
  await assertFails(
    setDoc(doc(userADb, 'projects', 'proj_1'), validProjectPayload({ projectId: 'proj_999' }))
  );

  // Dirty Dozen #5: Denial-of-Wallet Oversized String
  await assertFails(
    setDoc(doc(userADb, 'projects', 'proj_1'), validProjectPayload({ title: 'A'.repeat(250) }))
  );

  // Dirty Dozen #6: Invalid Stage Enum
  await assertFails(
    setDoc(doc(userADb, 'projects', 'proj_1'), validProjectPayload({ activeStage: 'stage99_hacked' }))
  );

  // Valid creation by verified owner succeeds
  await assertSucceeds(setDoc(doc(userADb, 'projects', 'proj_1'), validProjectPayload()));

  // Dirty Dozen #7: Immutable Field Mutation on Update
  await assertFails(
    updateDoc(doc(userADb, 'projects', 'proj_1'), {
      ownerId: 'user_B',
      updatedAt: serverTimestamp(),
    })
  );

  // Dirty Dozen #8: Client Timestamp Forgery
  await assertFails(
    updateDoc(doc(userADb, 'projects', 'proj_1'), {
      title: 'Updated Title',
      updatedAt: new Date(2020, 1, 1),
    })
  );

  // Dirty Dozen #9: Shadow Key in Update Action
  await assertFails(
    updateDoc(doc(userADb, 'projects', 'proj_1'), {
      title: 'Updated Title',
      secretFlag: '1',
      updatedAt: serverTimestamp(),
    })
  );

  // Dirty Dozen #10: Orphaned Transcription Create
  await assertFails(
    setDoc(doc(userADb, 'projects', 'nonexistent_proj', 'transcriptions', 'part-1'), {
      transcriptionId: 'part-1',
      projectId: 'nonexistent_proj',
      ownerId: 'user_A',
      staveIndex: 1,
      partName: 'Flute 1',
      shortName: 'Fl. 1',
      section: 'Woodwinds',
      clef: 'treble',
      transposition: 'C (Concert Pitch)',
      percussionPreset: 'none',
      filename: 'Flute_1.musicxml',
      musicxml: '<score-partwise/>',
      rawMusicxml: '<score-partwise/>',
      pagesProcessed: 1,
      manualEditsCount: 0,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Dirty Dozen #11: Cross-Tenant Transcription Hijack
  await assertFails(
    setDoc(doc(userBDb, 'projects', 'proj_1', 'transcriptions', 'part-1'), {
      transcriptionId: 'part-1',
      projectId: 'proj_1',
      ownerId: 'user_B',
      staveIndex: 1,
      partName: 'Flute 1',
      shortName: 'Fl. 1',
      section: 'Woodwinds',
      clef: 'treble',
      transposition: 'C (Concert Pitch)',
      percussionPreset: 'none',
      filename: 'Flute_1.musicxml',
      musicxml: '<score-partwise/>',
      rawMusicxml: '<score-partwise/>',
      pagesProcessed: 1,
      manualEditsCount: 0,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Dirty Dozen #12: Unauthorized Cross-User List Scraping
  await assertFails(
    getDocs(query(collection(userBDb, 'projects'), where('ownerId', '==', 'user_A')))
  );
}

export async function createRulesTestEnv() {
  return initializeTestEnvironment({
    projectId: 'gen-lang-client-0775192933',
    firestore: {
      rules: readFileSync('firestore.rules', 'utf8'),
    },
  });
}
