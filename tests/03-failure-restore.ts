/**
 * Failure + restore proof.
 * A generation that fails must restore the credit exactly once: never twice,
 * never not at all, even with retries, concurrent restores or a crash.
 */
import {
  TestServer, api, assert, balanceOf, createUser, ledgerOf, pass, step, summarise, waitForJob,
} from './harness.js';
import { adminDb } from '../src/supabase.js';
import { sweepStaleJobs } from '../src/services/generation-service.js';

async function setup(base: string, label: string) {
  const user = await createUser(base, label);
  const project = await api(base, '/api/projects', {
    method: 'POST',
    token: user.token,
    body: {
      name: `Restore ${label}`,
      characterBible: 'Omar: 35-year-old fisherman, grey-streaked beard, weathered tan, navy wool cap.',
      visualStyle: 'Documentary realism, overcast light, muted blues, handheld feel.',
    },
  });
  assert(project.status === 201, 'project created');
  return { user, projectId: project.body.id };
}

async function scene(base: string, token: string, projectId: string, idea: string) {
  const res = await api(base, `/api/projects/${projectId}/scenes`, {
    method: 'POST',
    token,
    body: { idea, aspectRatio: '9:16', durationSec: 5 },
  });
  assert(res.status === 201, 'scene created');
  return res.body;
}

async function main() {
  const server = await new TestServer().start();
  const base = server.baseUrl;

  try {
    // ------------------------------------------------------------------
    step('A. forced provider failure restores the credit exactly once');
    const { user, projectId } = await setup(base, 'fail');
    const s1 = await scene(base, user.token, projectId, 'Omar pulls a net onto a wooden boat at dawn. __FAIL__');
    const before = await balanceOf(user.id);
    const gen = await api(base, `/api/scenes/${s1.id}/generate`, { method: 'POST', token: user.token });
    assert(gen.status === 202, 'generate accepted');
    const afterDeduct = await balanceOf(user.id);
    summarise('balance', { before, afterDeduct });
    assert(afterDeduct === before - 1, 'credit deducted at start');

    const job = await waitForJob(base, user.token, gen.body.jobId);
    summarise('job', { status: job.status, code: job.errorCode, message: job.errorMessage });
    assert(job.status === 'failed', 'job ended failed');
    assert(job.videoUrl === null, 'no video URL on a failed job');

    const afterFail = await balanceOf(user.id);
    summarise('balance after failure', afterFail);
    assert(afterFail === before, `credit restored (expected ${before}, got ${afterFail})`);

    const ledger = await ledgerOf(user.id);
    const deducts = ledger.filter((t) => t.kind === 'deduct');
    const refunds = ledger.filter((t) => t.kind === 'refund');
    summarise('ledger', ledger.map((t) => `${t.kind} ${t.amount} -> ${t.balance_after}`));
    assert(deducts.length === 1, 'one deduct');
    assert(refunds.length === 1, 'exactly one refund');
    assert(refunds[0].refunds_transaction_id === deducts[0].id, 'refund points at the deduct it reverses');
    const sceneAfter = await api(base, `/api/scenes/${s1.id}`, { token: user.token });
    assert(sceneAfter.body.status === 'failed', 'scene marked failed');
    pass('failed generation -> one deduct, one refund, balance back to the original');

    // ------------------------------------------------------------------
    step('B. asking for the same restore again does nothing');
    const again = await adminDb.rpc('refund_credits', {
      p_deduct_transaction_id: deducts[0].id,
      p_reason: 'explicit duplicate restore attempt',
    });
    assert(!again.error, `refund call ok (${again.error?.message})`);
    const replayRow = Array.isArray(again.data) ? again.data[0] : again.data;
    summarise('duplicate refund result', { replayed: replayRow?.replayed, balance_after: replayRow?.balance_after });
    assert(replayRow?.replayed === true, 'duplicate restore is reported as a replay');
    const balanceAfterDup = await balanceOf(user.id);
    assert(balanceAfterDup === before, 'balance unchanged by the duplicate');
    assert((await ledgerOf(user.id)).filter((t) => t.kind === 'refund').length === 1, 'still exactly one refund row');
    pass('a second restore is a no-op replay, balance untouched');

    // ------------------------------------------------------------------
    step('C. 6 simultaneous restore attempts on the same charge');
    const parallel = await Promise.all(
      Array.from({ length: 6 }, () =>
        adminDb.rpc('refund_credits', { p_deduct_transaction_id: deducts[0].id, p_reason: 'parallel duplicate restore' }),
      ),
    );
    summarise('errors', parallel.filter((p) => p.error).map((p) => p.error?.message));
    assert(parallel.every((p) => !p.error), 'all six calls returned without error');
    const balanceAfterParallel = await balanceOf(user.id);
    assert(balanceAfterParallel === before, `balance still ${before} (got ${balanceAfterParallel})`);
    assert((await ledgerOf(user.id)).filter((t) => t.kind === 'refund').length === 1, 'still exactly one refund row');
    pass('6 simultaneous restores -> still one refund, balance unchanged');

    // ------------------------------------------------------------------
    step('D. a crash between failure and restore is repaired by the startup sweep');
    const { user: user2, projectId: project2 } = await setup(base, 'crash');
    const s2 = await scene(base, user2.token, project2, 'Omar mends a torn net on the pier. __FAIL__');
    const gen2 = await api(base, `/api/scenes/${s2.id}/generate`, { method: 'POST', token: user2.token });
    const job2 = await waitForJob(base, user2.token, gen2.body.jobId);
    assert(job2.status === 'failed', 'second job failed as expected');

    // simulate the crash: the refund row never landed and the balance still shows the charge
    const ledger2 = await ledgerOf(user2.id);
    const deduct2 = ledger2.find((t) => t.kind === 'deduct')!;
    const refund2 = ledger2.find((t) => t.kind === 'refund')!;
    await adminDb.from('credit_transactions').delete().eq('id', refund2.id);
    await adminDb.from('credit_accounts').update({ credits_balance: 9 }).eq('user_id', user2.id);
    summarise('balance with the refund removed', await balanceOf(user2.id));
    assert((await balanceOf(user2.id)) === 9, 'simulated the lost refund');

    const sweep1 = await sweepStaleJobs();
    summarise('first sweep', sweep1);
    const balanceRepaired = await balanceOf(user2.id);
    summarise('balance after repair', balanceRepaired);
    assert(balanceRepaired === 10, `sweep restored the missing credit (got ${balanceRepaired})`);
    assert((await ledgerOf(user2.id)).filter((t) => t.kind === 'refund').length === 1, 'repair wrote one refund row');

    const sweep2 = await sweepStaleJobs();
    summarise('second sweep', sweep2);
    assert((await balanceOf(user2.id)) === 10, 'second sweep changed nothing');
    assert((await ledgerOf(user2.id)).filter((t) => t.kind === 'refund').length === 1, 'still one refund row');
    assert(deduct2.amount === 1, 'sanity: the charge was one credit');
    pass('sweeper repairs a lost restore once, and is a no-op on the next run');

    // ------------------------------------------------------------------
    step('E. a stale in-flight job is failed and restored once by the sweep');
    const { user: user3, projectId: project3 } = await setup(base, 'stale');
    const s3 = await scene(base, user3.token, project3, 'Omar watches the horizon from the bow.');
    // create the job straight through the RPC so no worker in this process owns
    // it: the row really is abandoned, exactly like a job left behind by a crash
    const started3 = await adminDb.rpc('start_generation', {
      p_scene_id: s3.id,
      p_cost_credits: 1,
      p_provider: 'mock',
      p_idempotency_key: `stale-${s3.id}`,
    });
    assert(!started3.error, `start_generation ok (${started3.error?.message})`);
    const staleJobId = (Array.isArray(started3.data) ? started3.data[0] : started3.data).job_id;
    const balanceStaleBefore = await balanceOf(user3.id);
    const staleAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    await adminDb
      .from('generation_jobs')
      .update({ status: 'running', started_at: staleAt, queued_at: staleAt })
      .eq('id', staleJobId);

    const sweepStale = await sweepStaleJobs();
    summarise('stale sweep', sweepStale);
    const { data: staleJob } = await adminDb.from('generation_jobs').select('status, error_code').eq('id', staleJobId).single();
    summarise('stale job', staleJob);
    assert(staleJob?.status === 'failed', `stale job failed by the sweep (got ${staleJob?.status})`);
    assert(staleJob?.error_code === 'STALE_JOB', 'reason recorded');
    assert((await balanceOf(user3.id)) === balanceStaleBefore + 1, 'stale charge restored');
    const sweepAgain = await sweepStaleJobs();
    assert((await balanceOf(user3.id)) === balanceStaleBefore + 1, 'second sweep did not restore twice');
    summarise('second stale sweep', sweepAgain);
    pass('abandoned in-flight job failed and restored exactly once');

    step('F. retrying a failed scene after the restore charges again and succeeds');
    const fixed = await api(base, `/api/scenes/${s1.id}`, {
      method: 'PATCH',
      token: user.token,
      body: { idea: 'Omar pulls a net onto a wooden boat at dawn.' },
    });
    assert(fixed.status === 200, 'scene idea fixed (failure token removed)');
    const retry = await api(base, `/api/scenes/${s1.id}/generate`, {
      method: 'POST',
      token: user.token,
      body: { idempotencyKey: `retry-${s1.id}` },
    });
    assert(retry.status === 202, 'retry accepted');
    assert((await balanceOf(user.id)) === before - 1, 'retry charged exactly once');
    const retryJob = await waitForJob(base, user.token, retry.body.jobId);
    summarise('retry job', { status: retryJob.status, url: retryJob.videoUrl ? 'present' : null });
    assert(retryJob.status === 'succeeded', 'clean retry succeeded');
    const ledgerFinal = await ledgerOf(user.id);
    summarise('ledger', ledgerFinal.map((t) => `${t.kind} ${t.amount} -> ${t.balance_after}`));
    const finalBalance = await balanceOf(user.id);
    assert(finalBalance === before - 1, `one credit spent in total (got ${finalBalance})`);
    assert(ledgerFinal.filter((t) => t.kind === 'deduct').length === 2, 'two deducts: the failed run and the retry');
    assert(ledgerFinal.filter((t) => t.kind === 'refund').length === 1, 'one refund: only the failed run');
    pass('retrying after a restore charges again and produces a video');

    console.log('\nRESTORE: ALL CHECKS PASSED');
  } finally {
    await server.stop();
  }
}

main().catch((err) => {
  console.error('\nRESTORE FAILED:', err);
  process.exit(1);
});
