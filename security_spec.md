# Security Specification: Partitura Cloud Score Projects

## 1. Data Invariants

1. **Verified Identity Invariant**: Every write operation (`create`, `update`, `delete`) requires an authenticated user with a verified email address (`request.auth != null && request.auth.token.email_verified == true`).
2. **Project Ownership Invariant**: A `/projects/{projectId}` document can only be created, read (`get` / `list`), updated, or deleted by the authenticated user whose UID matches `ownerId`. Furthermore, `projectId` in the payload must strictly match the `{projectId}` path wildcard, and `ownerId` and `createdAt` are immutable across updates.
3. **Subcollection Master Gate & Atomicity Invariant**: A `/projects/{projectId}/transcriptions/{transcriptionId}` document can only be accessed or mutated if the parent `/projects/{projectId}` document exists (`exists()` / `existsAfter()`) AND its `ownerId` matches `request.auth.uid` (`get(/databases/$(database)/documents/projects/$(projectId)).data.ownerId == request.auth.uid`).
4. **Strict Schema & Size Boundaries**: Every string field enforces exact `minLength`/`maxLength` and `matches()` constraints synchronized with `firebase-blueprint.json`. Unlisted shadow fields are rejected via `keys().hasAll(...)` and `keys().hasOnly(...)` on create and `affectedKeys().hasOnly(...)` on action-based updates.
5. **Temporal Integrity Invariant**: `createdAt` must equal `request.time` on creation and remain immutable on update; `updatedAt` must equal `request.time` on both creation and update.

## 2. The "Dirty Dozen" Payloads (Designed to Break Identity, Integrity, and State)

1. **Payload 1 (Identity Spoofing on Project Create)**: Authenticated user `user_A` attempts to create `/projects/proj_1` with `ownerId: "user_B"`. -> `PERMISSION_DENIED`
2. **Payload 2 (Unverified Email Write)**: Authenticated user `user_A` with `email_verified: false` attempts to create `/projects/proj_1`. -> `PERMISSION_DENIED`
3. **Payload 3 (Shadow Field Injection on Create)**: User `user_A` creates `/projects/proj_1` with all required fields plus ghost field `"isAdmin": true`. -> `PERMISSION_DENIED`
4. **Payload 4 (Path Variable Mismatch / ID Poisoning)**: User `user_A` creates `/projects/proj_1` where payload `projectId` is `"proj_999"`. -> `PERMISSION_DENIED`
5. **Payload 5 (Denial-of-Wallet Oversized String)**: User `user_A` sets `title` to a 500-character string (exceeding `maxLength: 200`). -> `PERMISSION_DENIED`
6. **Payload 6 (Invalid Stage Enum)**: User `user_A` sets `activeStage` to `"stage99_hacked"`. -> `PERMISSION_DENIED`
7. **Payload 7 (Immutable Field Mutation on Update)**: User `user_A` updates `/projects/proj_1` and modifies `createdAt` or `ownerId`. -> `PERMISSION_DENIED`
8. **Payload 8 (Client Timestamp Forgery)**: User `user_A` updates `/projects/proj_1` with a past/future `updatedAt` timestamp instead of `request.time`. -> `PERMISSION_DENIED`
9. **Payload 9 (Shadow Key in Update Action)**: User `user_A` updates `/projects/proj_1` including an unauthorized field `"secretFlag": "1"`. -> `PERMISSION_DENIED`
10. **Payload 10 (Orphaned Transcription Create)**: User `user_A` attempts to create `/projects/nonexistent_proj/transcriptions/part-1` where the parent project does not exist. -> `PERMISSION_DENIED`
11. **Payload 11 (Cross-Tenant Transcription Hijack)**: User `user_B` attempts to write `/projects/proj_owned_by_A/transcriptions/part-1` while setting payload `ownerId: "user_B"`. -> `PERMISSION_DENIED`
12. **Payload 12 (Unauthorized Cross-User List Scraping)**: User `user_B` executes an unscoped collection list query on `/projects` without filtering `where('ownerId', '==', 'user_B')`. -> `PERMISSION_DENIED`
