# Phase 1 evidence

All numbers below come from the three suites in `tests/`, run against the real
Supabase project and the real Express app. Full logs: `/downloads/phase1-evidence/`.

## 1. End to end (`npm run test:e2e`)

- signup -> user created, credit account created, 10 credit bonus
- `GET /api/auth/me` -> balance 10 through RLS
- project created with character_bible + visual_style
- character reference still uploaded (multipart) to Storage, recorded on the project
- scene created (9:16, 5s) using the project defaults
- `POST /api/scenes/:id/generate` -> `202 {"jobId": "...", "balanceAfter": 9, "replayed": false}`
- balance read straight from Postgres right after the call: 9 (charged before any video work)
- job settled `succeeded`; enhanced prompt contains the character bible sentence,
  the visual style, the scene idea and the reference still label
- signed URL downloaded: 76,948 bytes, `content-type: video/mp4`,
  ffprobe -> h264 720x1280, duration 5.000000
- scene marked `ready`; ledger = `grant 10 -> 10`, `deduct 1 -> 9`, no refund
- RLS: a second user gets 404 on the project, the scene and the job, an empty
  project list, and no token gets 401
- 16:9 scene -> 1280x720 file; 10s scene -> 10.000000s file
- final balance 7 after three generations

## 2. Concurrency (`npm run test:concurrency`)

- A: balance forced to 1, 8 scenes, 8 simultaneous generate requests ->
  statuses `[202, 402 x7]`, balance 0, exactly one deduct row, exactly one job row
- B: one scene, one idempotency key, 6 simultaneous requests -> all 202, all
  the same jobId, exactly one `replayed: false`, charged once
- C: one scene, 5 different idempotency keys, simultaneous -> `[202, 409 x4]`
  (SCENE_BUSY), charged once, one job row
- D: 20 parallel `deduct_credits` calls on a 3-credit balance -> 3 succeed,
  17 refused, balance 0, three deduct rows

## 3. Failure and restore (`npm run test:restore`)

- A: forced provider failure -> job `failed` (`PROVIDER_FAILED`), balance 10 ->
  9 -> 10, ledger `deduct 1 -> 9`, `refund 1 -> 10`, refund points at its deduct
- B: repeating the restore returns `replayed: true`, balance unchanged, still
  one refund row
- C: 6 simultaneous restores of the same charge -> still one refund row,
  balance unchanged
- D: refund row deleted and balance set to 9 to simulate a crash -> first sweep
  `{failed: 0, repaired: 1}`, balance back to 10; second sweep `{failed: 0, repaired: 0}`
- E: an in-flight job backdated two hours -> sweep fails it as `STALE_JOB` and
  restores once; the next sweep changes nothing
- F: retry after a restore -> charged once more, job succeeded, ledger
  `deduct -> refund -> deduct`

## What exists on the Supabase account

- Project `ai-video-studio`, ref `vdbgzdoarngaoxwxzdtw`, in the existing
  "Telegraph" organization (free plan). `telegraph-media` untouched.
- Tables: `projects`, `character_references`, `scenes`, `generation_jobs`,
  `credit_accounts`, `credit_transactions` — RLS on and forced.
- Functions: `start_generation`, `deduct_credits`, `refund_credits`,
  `grant_credits`, `handle_new_user`, `touch_updated_at`.
- Trigger `on_auth_user_created` on `auth.users`.
- Buckets: `scene-videos` (private, mp4), `character-refs` (private, images).
- A personal access token named "ai-video-studio backend tooling", expiring in
  7 days, used only by `scripts/apply-sql.ts`.
