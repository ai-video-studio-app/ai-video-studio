import { Router } from 'express';
import { config } from '../config.js';
import { ApiError } from '../errors.js';
import { requireAuth } from '../middleware/auth.js';
import { adminDb } from '../supabase.js';
import { queue } from '../services/queue.js';

export const jobsRouter = Router();
jobsRouter.use(requireAuth);

/** A fresh signed URL for a finished video (the bucket is private). */
async function signedVideoUrl(path: string | null): Promise<string | null> {
  if (!path) return null;
  const { data, error } = await adminDb.storage
    .from(config.STORAGE_BUCKET)
    .createSignedUrl(path, config.SIGNED_URL_TTL_SECONDS);
  if (error || !data) return null;
  return data.signedUrl;
}

const toApi = async (row: Record<string, unknown>) => ({
  id: row.id,
  projectId: row.project_id,
  sceneId: row.scene_id,
  status: row.status,
  provider: row.provider,
  aspectRatio: row.aspect_ratio,
  durationSec: row.duration_sec,
  costCredits: row.cost_credits,
  sceneIdea: row.scene_idea,
  enhancedPrompt: row.enhanced_prompt,
  videoPath: row.video_path,
  videoUrl: row.status === 'succeeded' ? await signedVideoUrl(row.video_path as string | null) : null,
  videoUrlExpiresInSeconds: config.SIGNED_URL_TTL_SECONDS,
  errorCode: row.error_code,
  errorMessage: row.error_message,
  attempts: row.attempts,
  queuedAt: row.queued_at,
  startedAt: row.started_at,
  finishedAt: row.finished_at,
});

jobsRouter.get('/jobs/:id', async (req, res, next) => {
  try {
    const { data, error } = await req.db!.from('generation_jobs').select('*').eq('id', req.params.id).maybeSingle();
    if (error) throw ApiError.badRequest('GET_FAILED', error.message);
    if (!data) throw ApiError.notFound('job not found');
    res.json(await toApi(data));
  } catch (err) {
    next(err);
  }
});

jobsRouter.get('/scenes/:id/jobs', async (req, res, next) => {
  try {
    const { data, error } = await req
      .db!.from('generation_jobs')
      .select('*')
      .eq('scene_id', req.params.id)
      .order('queued_at', { ascending: false })
      .limit(20);
    if (error) throw ApiError.badRequest('LIST_FAILED', error.message);
    const jobs = [];
    for (const row of data ?? []) jobs.push(await toApi(row));
    res.json({ jobs });
  } catch (err) {
    next(err);
  }
});

/** Queue depth, for operators. */
jobsRouter.get('/jobs-queue', (_req, res) => {
  res.json(queue.depth);
});
