import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  SUPABASE_URL: z.string().url(),
  SUPABASE_ANON_KEY: z.string().min(20),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(20),
  PORT: z.coerce.number().default(8080),
  VIDEO_PROVIDER: z.enum(['mock', 'fal', 'replicate', 'huggingface']).default('mock'),
  STORAGE_BUCKET: z.string().default('scene-videos'),
  REFS_BUCKET: z.string().default('character-refs'),
  SIGNED_URL_TTL_SECONDS: z.coerce.number().default(604800),
  GENERATION_CONCURRENCY: z.coerce.number().default(2),
  STALE_JOB_MINUTES: z.coerce.number().default(15),
  FFMPEG_PATH: z.string().default('ffmpeg'),
  FFPROBE_PATH: z.string().default('ffprobe'),
  SCENE_COST_CREDITS: z.coerce.number().int().positive().default(1),
  MOCK_FORCE_FAIL: z.string().default('0'),
  MOCK_WIDTH_SHORT_SIDE: z.coerce.number().default(720),
  // Test-only: stretches a mock render so the "scene busy" path can be exercised.
  MOCK_RENDER_DELAY_MS: z.coerce.number().default(0),
  TMP_DIR: z.string().default('/tmp/ai-video-studio'),
  CORS_ORIGIN: z.string().default('*'),
  WEB_APP_DIR: z.string().optional(),
  /** Which prompt enhancer runs: the deterministic one, or the LLM one. */
  PROMPT_ENHANCER: z.enum(['rule', 'llm']).default('rule'),
  /** Google AI Studio (Gemini API) key. Required when PROMPT_ENHANCER=llm. */
  GEMINI_API_KEY: z.string().optional(),
  /** Exact model id to call, e.g. the current Gemini text model. No default on purpose. */
  GEMINI_MODEL: z.string().optional(),
  GEMINI_TIMEOUT_MS: z.coerce.number().default(20000),

  // ---- Real video engines -------------------------------------------------
  // Every engine is optional: the app runs on mock until a key is set, and a
  // provider whose key is missing refuses the job with PROVIDER_NOT_CONFIGURED
  // instead of silently falling back to a different engine.
  FAL_KEY: z.string().optional(),
  /** fal queue model path, e.g. fal-ai/kling-video/v2/master/text-to-video */
  FAL_MODEL: z.string().default('fal-ai/kling-video/v2/master/text-to-video'),
  REPLICATE_API_TOKEN: z.string().optional(),
  /** Replicate model as owner/name, e.g. minimax/video-01 */
  REPLICATE_MODEL: z.string().default('minimax/video-01'),
  HF_TOKEN: z.string().optional(),
  /** Hugging Face text-to-video model id, e.g. Lightricks/LTX-Video */
  HF_MODEL: z.string().default('Lightricks/LTX-Video'),
  /** Per-request HTTP timeout for engine calls. */
  PROVIDER_TIMEOUT_MS: z.coerce.number().default(120000),
  /** How often a queued engine job is polled, and for how long in total. */
  PROVIDER_POLL_INTERVAL_MS: z.coerce.number().default(5000),
  PROVIDER_POLL_TIMEOUT_MS: z.coerce.number().default(600000),
});

export const config = schema.parse(process.env);
export type Config = typeof config;
