import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { ApiError } from '../errors.js';
import { requireAuth } from '../middleware/auth.js';
import { credits } from '../services/credits.js';
import { queue } from '../services/queue.js';

export const scenesRouter = Router();
scenesRouter.use(requireAuth);

const sceneInput = z.object({
  title: z.string().trim().max(200).nullish(),
  idea: z.string().trim().min(1).max(4000),
  aspectRatio: z.enum(['9:16', '16:9']).optional(),
  durationSec: z.union([z.literal(5), z.literal(10)]).optional(),
  position: z.number().int().min(1).max(999).optional(),
});

const scenePatch = sceneInput.partial();

const toApi = (row: Record<string, unknown>) => ({
  id: row.id,
  projectId: row.project_id,
  title: row.title,
  idea: row.idea,
  aspectRatio: row.aspect_ratio,
  durationSec: row.duration_sec,
  status: row.status,
  latestJobId: row.latest_job_id,
  videoPath: row.video_path,
  position: row.position,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

scenesRouter.post('/projects/:projectId/scenes', async (req, res, next) => {
  try {
    const input = sceneInput.parse(req.body);
    const { data: project, error: projectError } = await req
      .db!.from('projects')
      .select('id, default_aspect_ratio, default_duration_sec')
      .eq('id', req.params.projectId)
      .maybeSingle();
    if (projectError) throw ApiError.badRequest('LOOKUP_FAILED', projectError.message);
    if (!project) throw ApiError.notFound('project not found');

    const { data, error } = await req
      .db!.from('scenes')
      .insert({
        project_id: project.id,
        user_id: req.user!.id,
        title: input.title ?? null,
        idea: input.idea,
        aspect_ratio: input.aspectRatio ?? project.default_aspect_ratio,
        duration_sec: input.durationSec ?? project.default_duration_sec,
        position: input.position ?? 1,
      })
      .select('*')
      .single();
    if (error) throw ApiError.badRequest('CREATE_FAILED', error.message);
    res.status(201).json(toApi(data));
  } catch (err) {
    next(err);
  }
});

scenesRouter.get('/projects/:projectId/scenes', async (req, res, next) => {
  try {
    const { data, error } = await req
      .db!.from('scenes')
      .select('*')
      .eq('project_id', req.params.projectId)
      .order('position', { ascending: true });
    if (error) throw ApiError.badRequest('LIST_FAILED', error.message);
    res.json({ scenes: (data ?? []).map(toApi) });
  } catch (err) {
    next(err);
  }
});

scenesRouter.get('/scenes/:id', async (req, res, next) => {
  try {
    const { data, error } = await req.db!.from('scenes').select('*').eq('id', req.params.id).maybeSingle();
    if (error) throw ApiError.badRequest('GET_FAILED', error.message);
    if (!data) throw ApiError.notFound('scene not found');
    res.json(toApi(data));
  } catch (err) {
    next(err);
  }
});

scenesRouter.patch('/scenes/:id', async (req, res, next) => {
  try {
    const input = scenePatch.parse(req.body);
    const row: Record<string, unknown> = {};
    if (input.title !== undefined) row.title = input.title;
    if (input.idea !== undefined) row.idea = input.idea;
    if (input.aspectRatio !== undefined) row.aspect_ratio = input.aspectRatio;
    if (input.durationSec !== undefined) row.duration_sec = input.durationSec;
    if (input.position !== undefined) row.position = input.position;

    const { data, error } = await req
      .db!.from('scenes')
      .update(row)
      .eq('id', req.params.id)
      .select('*')
      .maybeSingle();
    if (error) throw ApiError.badRequest('UPDATE_FAILED', error.message);
    if (!data) throw ApiError.notFound('scene not found');
    res.json(toApi(data));
  } catch (err) {
    next(err);
  }
});

scenesRouter.delete('/scenes/:id', async (req, res, next) => {
  try {
    const { data, error } = await req.db!.from('scenes').delete().eq('id', req.params.id).select('id').maybeSingle();
    if (error) throw ApiError.badRequest('DELETE_FAILED', error.message);
    if (!data) throw ApiError.notFound('scene not found');
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

const generateInput = z.object({
  idempotencyKey: z.string().trim().min(8).max(200).optional(),
  costCredits: z.number().int().positive().max(100).optional(),
  /** Character reference stills to send. Omitted = every still on the project. */
  referenceIds: z.array(z.string().uuid()).max(12).optional(),
});

/**
 * POST /api/scenes/:id/generate
 * Charges the credit and creates the job in one transaction, then hands the
 * job to the queue. Returns 202 with the job id the client polls.
 */
scenesRouter.post('/scenes/:id/generate', async (req, res, next) => {
  try {
    const input = generateInput.parse(req.body ?? {});
    const idempotencyKey = input.idempotencyKey ?? `gen:${req.params.id}:${randomUUID()}`;

    const result = await credits.startGeneration({
      sceneId: req.params.id,
      costCredits: input.costCredits ?? config.SCENE_COST_CREDITS,
      provider: config.VIDEO_PROVIDER,
      idempotencyKey,
      db: req.db!,
    });

    if (!result.replayed) queue.enqueue(result.jobId, { referenceIds: input.referenceIds });

    res.status(202).json({
      jobId: result.jobId,
      status: 'queued',
      idempotencyKey,
      deductTransactionId: result.deductTransactionId,
      balanceAfter: result.balanceAfter,
      replayed: result.replayed,
      pollUrl: `/api/jobs/${result.jobId}`,
    });
  } catch (err) {
    next(err);
  }
});
