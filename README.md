# ai-video-studio — Phase 1 backend

AI video generation MVP. Phase 1 is the backend and the data model: projects,
scenes, a safe credit engine, an async generation pipeline, a provider
interface with a working mock engine, and Supabase Storage for the finished
videos. The Flutter app is Phase 2.

Stack: Node.js 22 + TypeScript + Express 4, Supabase (Postgres, Auth, Storage).

## What is here

```
sql/                     schema, credit engine, RLS, storage buckets, grants
src/config.ts            env parsing (zod)
src/supabase.ts          service-role client, anon client, per-request user client
src/middleware/auth.ts   bearer token -> verified Supabase user + RLS client
src/providers/           VideoGenerationProvider interface + MockVideoProvider
src/services/            prompt enhancer, credit engine wrapper, job runner, queue
src/routes/              auth, projects (+character refs), scenes, jobs, credits
tests/                   end-to-end, concurrency, failure/restore suites
scripts/apply-sql.ts     applies sql/*.sql over the Supabase Management API
```

## Data model

- `projects` — name, description, `character_bible` (text), `visual_style`,
  default aspect ratio and duration.
- `character_references` — the project's reference stills (storage path, label,
  mime, size). Reference-image conditioning is what holds a face across scenes,
  so the set lives with the project and every scene prompt carries it.
- `scenes` — a 5 or 10 second shot inside a project: `idea`, `aspect_ratio`
  (9:16 or 16:9), `duration_sec`, `status`, latest job, video path.
- `generation_jobs` — one durable row per generation attempt: status,
  provider, enhanced prompt, cost, deduct transaction, video path, error.
- `credit_accounts` — one row per user, `credits_balance`, never negative.
- `credit_transactions` — append-only ledger (grant / deduct / refund) with a
  unique `idempotency_key` per user and a unique `refunds_transaction_id`, so a
  charge or a restore can only ever land once.

Row level security is on (and forced) for every table: a signed-in user sees
only their own rows. Credit balances and the ledger are readable but never
writable by a client — money moves only through `SECURITY DEFINER` functions.

## The credit engine

| function | what it guarantees |
| --- | --- |
| `start_generation(scene_id, cost, provider, idempotency_key)` | locks the scene row, creates the job and charges the credit in one transaction. Two taps on one scene cannot produce two jobs or two charges. |
| `deduct_credits(user, amount, key, …)` | single guarded `UPDATE ... WHERE credits_balance >= amount`. Postgres serialises the row update, so concurrent charges cannot both read the same balance. A unique violation on the idempotency key undoes the decrement and returns the charge that actually exists. |
| `refund_credits(deduct_id)` | locks the deduct row, restores at most once (unique `refunds_transaction_id`), and reports `replayed` on any repeat. |
| `grant_credits(user, amount, reason, key)` | service-role only; used for the signup bonus and top-ups. |
| `sweepStaleJobs()` (server startup) | fails anything left queued/running past the stale window and restores its credit; repairs failed jobs whose restore never landed. Both paths are idempotent. |

Signup bonus: 10 credits, written by the `on_auth_user_created` trigger in the
same transaction as the user row.

## Generation pipeline

1. `POST /api/scenes/:id/generate` → `start_generation` charges and queues.
2. Worker claims the job with a conditional `UPDATE ... WHERE status='queued'`.
3. `RuleBasedPromptEnhancer` merges the scene idea, the project's
   `character_bible` and `visual_style`, the reference set and the format into
   one English production prompt (subject, action, style, camera, framing,
   lighting, motion, references, format, negative prompt).
4. `VideoGenerationProvider.generate({prompt, aspectRatio, durationSec, referenceImages, seed})`.
5. The finished file is uploaded to the private `scene-videos` bucket at
   `<user>/<scene>/<job>.mp4`.
6. Job and scene are settled; `GET /api/jobs/:id` returns a fresh signed URL.
7. On any failure the credit is restored once and the job records the error.

### MockVideoProvider

A real encoder, not a stub: it takes the project's first character reference
still (or a procedural still when the project has none), applies a slow Ken
Burns zoom, burns a `MOCK PROVIDER - <aspect> - <duration>s` label on the
frame, and writes H.264/AAC mp4 at exactly the requested aspect ratio and
duration (720x1280 or 1280x720, 5 or 10 seconds), then verifies the output with
ffprobe before returning it. Failure injection for tests: an idea containing
`__FAIL__`, or `MOCK_FORCE_FAIL=1`.

### Adding a real engine (Phase 4)

Implement `VideoGenerationProvider` in `src/providers/`, register it in
`src/providers/index.ts`, set `VIDEO_PROVIDER`. Nothing else changes: the
credit engine, the job runner, the storage path and the API stay as they are.

## Running it

```bash
npm install
cp .env.example .env          # fill SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY
npm run sql:apply             # or paste sql/*.sql into the Supabase SQL editor, in order
npm run dev                   # http://localhost:8080
```

`npm run sql:apply` needs `SUPABASE_ACCESS_TOKEN` (personal access token) and
`SUPABASE_PROJECT_REF`.

## API

```
GET    /healthz
POST   /api/auth/signup              {email, password} -> tokens + balance
POST   /api/auth/signin              {email, password} -> tokens
GET    /api/auth/me                  user + balance

POST   /api/projects                 {name, description, characterBible, visualStyle, defaultAspectRatio, defaultDurationSec}
GET    /api/projects
GET    /api/projects/:id
PATCH  /api/projects/:id
DELETE /api/projects/:id
POST   /api/projects/:id/character-refs        multipart: image, label
GET    /api/projects/:id/character-refs
DELETE /api/projects/:id/character-refs/:refId

POST   /api/projects/:id/scenes      {title, idea, aspectRatio, durationSec}
GET    /api/projects/:id/scenes
GET    /api/scenes/:id
PATCH  /api/scenes/:id
DELETE /api/scenes/:id
POST   /api/scenes/:id/generate      {idempotencyKey?} -> 202 {jobId, balanceAfter, pollUrl}

GET    /api/jobs/:id                 status, enhanced prompt, signed videoUrl
GET    /api/scenes/:id/jobs
GET    /api/credits                  balance + ledger
```

## Tests

```bash
npm run test:e2e            # full cycle, RLS, both aspect ratios, 5s and 10s
npm run test:concurrency    # parallel charges, same-key replays, scene lock, DB-level race
npm run test:restore        # forced failure, duplicate/concurrent restores, crash repair, stale sweep
```

Each suite boots the real Express app on an ephemeral port, makes real HTTP
requests and talks to the real Supabase project. Logs of the runs are in
`/downloads/phase1-evidence/`.

## Known limits at the end of Phase 1

- `RuleBasedPromptEnhancer` cannot translate. An Arabic scene idea is carried
  verbatim in the ACTION line and flagged `translationPending`; a real
  translation pass belongs to the Phase 3 LLM enhancer.
- Mock videos are a zoom of the project's reference still. That is the point of
  the mock: it exercises the player, storage and duration handling for free.
- Auth uses Supabase email/password through this API. The Flutter client can
  talk to Supabase Auth directly instead; the API only needs the bearer token.

## Phase 3 — the prompt layer

The prompt layer has two enhancers behind one interface
(`src/services/prompt-enhancer.ts`):

- `RuleBasedPromptEnhancer` — deterministic, no key, no cost. It cannot
  translate, so an Arabic idea is carried verbatim and flagged
  `translationPending`.
- `GeminiPromptEnhancer` — a real LLM call that translates and writes the
  production prompt (subject, action, camera, lighting, motion, style,
  negative), wrapped in `FallbackPromptEnhancer`, which falls back to the
  rule-based enhancer on any error, timeout or malformed response. A generation
  job never fails because the prompt layer had a bad minute.

Configuration (all optional; the rule-based enhancer is the default):

| Variable | Meaning |
| --- | --- |
| `PROMPT_ENHANCER` | `rule` (default) or `llm` |
| `GEMINI_API_KEY` | Google AI Studio (Gemini API) key, sent as `x-goog-api-key`; never in a URL, never in the app |
| `GEMINI_MODEL` | exact model id to call. Required with `llm`, no default on purpose |
| `GEMINI_TIMEOUT_MS` | per-call timeout, default 20000 |

`PROMPT_ENHANCER=llm` without a key or model logs a warning and keeps the
rule-based enhancer, so a half-configured environment still generates.

Tests, no key and no network: `npm run test:enhancer` injects a fake fetch and
asserts the request shape (key in header, idea and bible in the body), the
parsing, the `translationPending: false` result, and both fallback paths.

## Video engines

The generation service talks to one interface (`src/providers/types.ts`), so an
engine is chosen with `VIDEO_PROVIDER` and nothing else in the app changes.

| `VIDEO_PROVIDER` | Engine | Needs | Reference stills |
| --- | --- | --- | --- |
| `mock` (default) | local FFmpeg encoder, labelled MOCK on every frame | nothing | yes |
| `fal` | fal.ai queue (Kling, Veo, Hailuo...) | `FAL_KEY` | yes, sent as a data URI |
| `replicate` | Replicate predictions | `REPLICATE_API_TOKEN` | yes, sent as a data URI |
| `huggingface` | Hugging Face Inference API | `HF_TOKEN` | no, declared unsupported |

| Variable | Meaning |
| --- | --- |
| `FAL_KEY` | fal.ai key, sent as `Authorization: Key ...` |
| `FAL_MODEL` | queue model path, default `fal-ai/kling-video/v2/master/text-to-video` |
| `REPLICATE_API_TOKEN` | Replicate token, sent as a bearer |
| `REPLICATE_MODEL` | `owner/name`, default `minimax/video-01` |
| `HF_TOKEN` | Hugging Face token, sent as a bearer |
| `HF_MODEL` | model id, default `Lightricks/LTX-Video` |
| `PROVIDER_TIMEOUT_MS` | per HTTP call, default 120000 |
| `PROVIDER_POLL_INTERVAL_MS` | how often a queued engine job is polled, default 5000 |
| `PROVIDER_POLL_TIMEOUT_MS` | total wait for one job, default 600000 |

An engine whose key is missing refuses the job with `PROVIDER_NOT_CONFIGURED`
and the credit is restored; it never quietly generates on a different engine.
Every finished file is read back with ffprobe before it is accepted, so the
duration and dimensions stored on the job are measured, not assumed.
`/healthz` reports `providers` (registered) and `providersReady` (configured).

Tests, no key and no network: `npm run test:providers` drives all three real
engines through an injected fetch and asserts the request each one sends, the
polling loop, the download-and-measure step, and every failure path.
