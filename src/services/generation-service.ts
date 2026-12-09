import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../config.js';
import { getProvider } from '../providers/index.js';
import type { AspectRatio, DurationSec, ReferenceImage } from '../providers/types.js';
import { adminDb } from '../supabase.js';
import { credits } from './credits.js';
import { enhancer } from './prompt-enhancer.js';

interface JobRow {
  id: string;
  user_id: string;
  project_id: string;
  scene_id: string;
  status: string;
  provider: string;
  aspect_ratio: AspectRatio;
  duration_sec: DurationSec;
  scene_idea: string;
  cost_credits: number;
  deduct_transaction_id: string | null;
  attempts: number;
}

export interface ProcessOutcome {
  jobId: string;
  status: 'succeeded' | 'failed' | 'skipped';
  reason?: string;
  videoPath?: string;
  restored?: boolean;
  balanceAfter?: number;
}

/**
 * Runs one generation job end to end: enhance the prompt, call the provider,
 * upload the finished video to Supabase Storage, then settle the job.
 *
 * Every step is idempotent:
 *  - the job is claimed with a conditional UPDATE, so two workers cannot run it
 *  - the refund is keyed on the deduct transaction, so a failure can only ever
 *    restore once, even if the worker retries or the sweeper runs at the same time
 */
export async function processJob(
  jobId: string,
  options: { referenceIds?: string[] } = {},
): Promise<ProcessOutcome> {
  // 1. claim: only one worker can move a queued job to running
  const { data: claimed, error: claimError } = await adminDb
    .from('generation_jobs')
    .update({ status: 'running', started_at: new Date().toISOString(), attempts: 1 })
    .eq('id', jobId)
    .eq('status', 'queued')
    .select('*')
    .maybeSingle();
  if (claimError) throw new Error(`claim failed: ${claimError.message}`);
  if (!claimed) return { jobId, status: 'skipped', reason: 'job was not queued' };

  const job = claimed as JobRow;
  let workDir: string | null = null;

  try {
    // 2. project context (character bible, visual style, reference stills)
    const [{ data: project, error: projError }, { data: refRows, error: refError }] = await Promise.all([
      adminDb.from('projects').select('*').eq('id', job.project_id).single(),
      adminDb
        .from('character_references')
        .select('*')
        .eq('project_id', job.project_id)
        .order('position', { ascending: true }),
    ]);
    if (projError) throw new Error(`project lookup failed: ${projError.message}`);
    if (refError) throw new Error(`reference lookup failed: ${refError.message}`);

    // 3. pull the reference stills down so the provider can read them
    workDir = await mkdtemp(join(tmpdir(), 'job-'));
    const referenceImages: ReferenceImage[] = [];
    const selected = options.referenceIds?.length
      ? (refRows ?? []).filter((r) => options.referenceIds!.includes(r.id))
      : (refRows ?? []);
    for (const ref of selected) {
      const { data: blob, error: dlError } = await adminDb.storage
        .from(config.REFS_BUCKET)
        .download(ref.storage_path);
      if (dlError || !blob) continue; // a missing still must not kill the generation
      const ext = ref.storage_path.split('.').pop() ?? 'png';
      const localPath = join(workDir, `${ref.id}.${ext}`);
      await writeFile(localPath, Buffer.from(await blob.arrayBuffer()));
      referenceImages.push({
        id: ref.id,
        label: ref.label,
        storagePath: ref.storage_path,
        mimeType: ref.mime_type,
        localPath,
      });
    }

    // 4. merge idea + character bible + visual style into one English prompt
    const enhanced = await enhancer.enhance({
      idea: job.scene_idea,
      characterBible: project.character_bible ?? '',
      visualStyle: project.visual_style ?? '',
      aspectRatio: job.aspect_ratio,
      durationSec: job.duration_sec,
      referenceImages,
    });

    await adminDb
      .from('generation_jobs')
      .update({ enhanced_prompt: enhanced.prompt })
      .eq('id', job.id);

    // 5. generate
    const provider = getProvider(job.provider);
    const result = await provider.generate({
      prompt: enhanced.prompt,
      aspectRatio: job.aspect_ratio,
      durationSec: job.duration_sec,
      referenceImages,
      seed: hashSeed(job.id),
      metadata: { sections: enhanced.sections, enhancer: enhanced.enhancer },
    });

    // 6. upload to Supabase Storage
    const { readFile } = await import('node:fs/promises');
    const bytes = await readFile(result.filePath);
    const objectPath = `${job.user_id}/${job.scene_id}/${job.id}.mp4`;
    const { error: uploadError } = await adminDb.storage
      .from(config.STORAGE_BUCKET)
      .upload(objectPath, bytes, { contentType: 'video/mp4', upsert: true });
    await result.cleanup();
    if (uploadError) throw new Error(`upload failed: ${uploadError.message}`);

    // 7. settle
    const now = new Date().toISOString();
    const { error: jobError } = await adminDb
      .from('generation_jobs')
      .update({
        status: 'succeeded',
        provider_job_ref: result.providerJobRef,
        video_path: objectPath,
        video_mime: result.mimeType,
        finished_at: now,
      })
      .eq('id', job.id);
    if (jobError) throw new Error(`job update failed: ${jobError.message}`);

    await adminDb
      .from('scenes')
      .update({ status: 'ready', video_path: objectPath, latest_job_id: job.id })
      .eq('id', job.scene_id);

    return { jobId: job.id, status: 'succeeded', videoPath: objectPath };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code = (err as { code?: string }).code ?? 'GENERATION_FAILED';

    // restore the credit exactly once, then settle the job
    let restored = false;
    let balanceAfter: number | undefined;
    if (job.deduct_transaction_id) {
      try {
        const movement = await credits.refund(job.deduct_transaction_id, `generation failed: ${code}`);
        restored = true;
        balanceAfter = movement.balanceAfter;
      } catch (refundErr) {
        // the sweeper retries this; never let it mask the original failure
        console.error('refund failed for job', job.id, refundErr);
      }
    }

    await adminDb
      .from('generation_jobs')
      .update({
        status: 'failed',
        error_code: code,
        error_message: message.slice(0, 1000),
        finished_at: new Date().toISOString(),
      })
      .eq('id', job.id);
    await adminDb.from('scenes').update({ status: 'failed' }).eq('id', job.scene_id);

    return { jobId: job.id, status: 'failed', reason: message, restored, balanceAfter };
  } finally {
    if (workDir) await rm(workDir, { recursive: true, force: true });
  }
}

/**
 * Startup sweep. Anything still queued/running past the stale window is
 * treated as failed and restored; anything failed whose charge was never
 * restored gets restored now. Both paths are idempotent.
 */
export async function sweepStaleJobs(): Promise<{ failed: number; repaired: number }> {
  const cutoff = new Date(Date.now() - config.STALE_JOB_MINUTES * 60_000).toISOString();

  const { data: stale } = await adminDb
    .from('generation_jobs')
    .select('id, deduct_transaction_id, scene_id, status')
    .in('status', ['queued', 'running'])
    .lt('queued_at', cutoff);

  let failed = 0;
  for (const job of stale ?? []) {
    if (job.deduct_transaction_id) {
      try {
        await credits.refund(job.deduct_transaction_id, 'stale job swept on startup');
      } catch (err) {
        console.error('sweep refund failed', job.id, err);
      }
    }
    await adminDb
      .from('generation_jobs')
      .update({
        status: 'failed',
        error_code: 'STALE_JOB',
        error_message: 'job exceeded the stale window and was swept',
        finished_at: new Date().toISOString(),
      })
      .eq('id', job.id);
    await adminDb.from('scenes').update({ status: 'failed' }).eq('id', job.scene_id);
    failed += 1;
  }

  const { data: failedJobs } = await adminDb
    .from('generation_jobs')
    .select('id, deduct_transaction_id')
    .eq('status', 'failed')
    .not('deduct_transaction_id', 'is', null);

  let repaired = 0;
  for (const job of failedJobs ?? []) {
    if (!job.deduct_transaction_id) continue;
    const { data: existing } = await adminDb
      .from('credit_transactions')
      .select('id')
      .eq('refunds_transaction_id', job.deduct_transaction_id)
      .maybeSingle();
    if (existing) continue;
    try {
      await credits.refund(job.deduct_transaction_id, 'missing refund repaired by sweeper');
      repaired += 1;
    } catch (err) {
      console.error('repair refund failed', job.id, err);
    }
  }

  return { failed, repaired };
}

function hashSeed(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i += 1) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h % 2_147_483_647);
}
