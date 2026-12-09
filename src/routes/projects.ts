import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { config } from '../config.js';
import { ApiError } from '../errors.js';
import { requireAuth } from '../middleware/auth.js';

export const projectsRouter = Router();
projectsRouter.use(requireAuth);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
});

const projectInput = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(2000).nullish(),
  characterBible: z.string().max(20000).default(''),
  visualStyle: z.string().max(5000).default(''),
  defaultAspectRatio: z.enum(['9:16', '16:9']).default('9:16'),
  defaultDurationSec: z.union([z.literal(5), z.literal(10)]).default(5),
});

const projectPatch = projectInput.partial();

const toApi = (row: Record<string, unknown>, refs: unknown[] = []) => ({
  id: row.id,
  name: row.name,
  description: row.description,
  characterBible: row.character_bible,
  visualStyle: row.visual_style,
  defaultAspectRatio: row.default_aspect_ratio,
  defaultDurationSec: row.default_duration_sec,
  characterReferences: refs.map((r) => {
    const ref = r as Record<string, unknown>;
    return {
      id: ref.id,
      label: ref.label,
      storagePath: ref.storage_path,
      mimeType: ref.mime_type,
      byteSize: ref.byte_size,
      position: ref.position,
    };
  }),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const toRow = (input: z.infer<typeof projectInput> | z.infer<typeof projectPatch>) => {
  const row: Record<string, unknown> = {};
  if (input.name !== undefined) row.name = input.name;
  if (input.description !== undefined) row.description = input.description;
  if (input.characterBible !== undefined) row.character_bible = input.characterBible;
  if (input.visualStyle !== undefined) row.visual_style = input.visualStyle;
  if (input.defaultAspectRatio !== undefined) row.default_aspect_ratio = input.defaultAspectRatio;
  if (input.defaultDurationSec !== undefined) row.default_duration_sec = input.defaultDurationSec;
  return row;
};

projectsRouter.post('/projects', async (req, res, next) => {
  try {
    const input = projectInput.parse(req.body);
    const { data, error } = await req
      .db!.from('projects')
      .insert({ ...toRow(input), user_id: req.user!.id })
      .select('*')
      .single();
    if (error) throw ApiError.badRequest('CREATE_FAILED', error.message);
    res.status(201).json(toApi(data));
  } catch (err) {
    next(err);
  }
});

projectsRouter.get('/projects', async (req, res, next) => {
  try {
    const { data, error } = await req
      .db!.from('projects')
      .select('*, scenes(count), character_references(*)')
      .order('created_at', { ascending: false });
    if (error) throw ApiError.badRequest('LIST_FAILED', error.message);
    res.json({
      projects: (data ?? []).map((row) =>
        toApi(row as Record<string, unknown>, (row as { character_references?: unknown[] }).character_references ?? []),
      ),
    });
  } catch (err) {
    next(err);
  }
});

projectsRouter.get('/projects/:id', async (req, res, next) => {
  try {
    const { data, error } = await req
      .db!.from('projects')
      .select('*, character_references(*)')
      .eq('id', req.params.id)
      .maybeSingle();
    if (error) throw ApiError.badRequest('GET_FAILED', error.message);
    if (!data) throw ApiError.notFound('project not found');
    res.json(toApi(data as Record<string, unknown>, data.character_references ?? []));
  } catch (err) {
    next(err);
  }
});

projectsRouter.patch('/projects/:id', async (req, res, next) => {
  try {
    const input = projectPatch.parse(req.body);
    const { data, error } = await req
      .db!.from('projects')
      .update(toRow(input))
      .eq('id', req.params.id)
      .select('*')
      .maybeSingle();
    if (error) throw ApiError.badRequest('UPDATE_FAILED', error.message);
    if (!data) throw ApiError.notFound('project not found');
    res.json(toApi(data));
  } catch (err) {
    next(err);
  }
});

projectsRouter.delete('/projects/:id', async (req, res, next) => {
  try {
    const { data, error } = await req
      .db!.from('projects')
      .delete()
      .eq('id', req.params.id)
      .select('id')
      .maybeSingle();
    if (error) throw ApiError.badRequest('DELETE_FAILED', error.message);
    if (!data) throw ApiError.notFound('project not found');
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Character reference stills. The text bible alone cannot hold a face across
// scenes, so a project keeps a set of stills that every scene prompt carries.
// ---------------------------------------------------------------------------
projectsRouter.post('/projects/:id/character-refs', upload.single('image'), async (req, res, next) => {
  try {
    const projectId = req.params.id;
    const { data: project, error: projectError } = await req
      .db!.from('projects')
      .select('id')
      .eq('id', projectId)
      .maybeSingle();
    if (projectError) throw ApiError.badRequest('LOOKUP_FAILED', projectError.message);
    if (!project) throw ApiError.notFound('project not found');
    if (!req.file) throw ApiError.badRequest('MISSING_FILE', 'send the image as multipart field "image"');

    const allowed = ['image/png', 'image/jpeg', 'image/webp'];
    if (!allowed.includes(req.file.mimetype)) {
      throw ApiError.badRequest('BAD_MIME', `image must be one of ${allowed.join(', ')}`);
    }

    const label = (req.body?.label as string | undefined)?.trim() || 'reference';
    const ext = extname(req.file.originalname || '').replace('.', '') || 'png';
    const storagePath = `${req.user!.id}/${projectId}/${randomUUID()}.${ext}`;

    const { error: uploadError } = await req
      .db!.storage.from(config.REFS_BUCKET)
      .upload(storagePath, req.file.buffer, { contentType: req.file.mimetype, upsert: false });
    // The bucket is private and has no client write policy, so the upload runs
    // with the user's own token only if a policy allows it; the service role
    // path is used instead to keep storage write access server-side.
    if (uploadError) {
      const { adminDb } = await import('../supabase.js');
      const { error: adminUploadError } = await adminDb.storage
        .from(config.REFS_BUCKET)
        .upload(storagePath, req.file.buffer, { contentType: req.file.mimetype, upsert: false });
      if (adminUploadError) throw new ApiError(500, 'UPLOAD_FAILED', adminUploadError.message);
    }

    const { data, error } = await req
      .db!.from('character_references')
      .insert({
        project_id: projectId,
        user_id: req.user!.id,
        label,
        storage_path: storagePath,
        mime_type: req.file.mimetype,
        byte_size: req.file.size,
      })
      .select('*')
      .single();
    if (error) throw ApiError.badRequest('CREATE_FAILED', error.message);

    res.status(201).json({
      id: data.id,
      label: data.label,
      storagePath: data.storage_path,
      mimeType: data.mime_type,
      byteSize: data.byte_size,
    });
  } catch (err) {
    next(err);
  }
});

projectsRouter.get('/projects/:id/character-refs', async (req, res, next) => {
  try {
    const { data, error } = await req
      .db!.from('character_references')
      .select('*')
      .eq('project_id', req.params.id)
      .order('position', { ascending: true });
    if (error) throw ApiError.badRequest('LIST_FAILED', error.message);
    res.json({ references: data ?? [] });
  } catch (err) {
    next(err);
  }
});

projectsRouter.delete('/projects/:id/character-refs/:refId', async (req, res, next) => {
  try {
    const { data, error } = await req
      .db!.from('character_references')
      .delete()
      .eq('id', req.params.refId)
      .eq('project_id', req.params.id)
      .select('storage_path')
      .maybeSingle();
    if (error) throw ApiError.badRequest('DELETE_FAILED', error.message);
    if (!data) throw ApiError.notFound('reference not found');
    const { adminDb } = await import('../supabase.js');
    await adminDb.storage.from(config.REFS_BUCKET).remove([data.storage_path]);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});
