/**
 * Concurrency proof for the credit engine.
 * Real parallel HTTP requests against the real Postgres functions, not a
 * description of what should happen.
 */
import {
  TestServer, api, assert, balanceOf, createUser, ledgerOf, pass, step, summarise,
} from './harness.js';
import { adminDb } from '../src/supabase.js';

async function newProject(base: string, token: string, name: string) {
  const res = await api(base, '/api/projects', {
    method: 'POST',
    token,
    body: { name, characterBible: 'Mona: 30-year-old architect, short black hair, green eyes, denim jacket.', visualStyle: 'Neo-noir, cool teal palette, hard shadows.' },
  });
  assert(res.status === 201, `project created (${res.status})`);
  return res.body;
}

async function newScene(base: string, token: string, projectId: string, idea: string) {
  const res = await api(base, `/api/projects/${projectId}/scenes`, {
    method: 'POST',
    token,
    body: { idea, aspectRatio: '9:16', durationSec: 5 },
  });
  assert(res.status === 201, `scene created (${res.status} ${JSON.stringify(res.body)})`);
  return res.body;
}

async function main() {
  const server = await new TestServer().start();
  const base = server.baseUrl;

  try {
    // ------------------------------------------------------------------
    step('A. one credit, 8 scenes, 8 simultaneous generate requests');
    const userA = await createUser(base, 'race');
    const projectA = await newProject(base, userA.token, 'Race A');
    const scenesA = [];
    for (let i = 0; i < 8; i += 1) {
      scenesA.push(await newScene(base, userA.token, projectA.id, `Mona crosses an empty parking deck, take ${i}.`));
    }
    await adminDb.from('credit_accounts').update({ credits_balance: 1 }).eq('user_id', userA.id);
    summarise('balance before', await balanceOf(userA.id));

    const started = Date.now();
    const results = await Promise.all(
      scenesA.map((scene) =>
        api(base, `/api/scenes/${scene.id}/generate`, { method: 'POST', token: userA.token, body: {} }),
      ),
    );
    const elapsed = Date.now() - started;
    const accepted = results.filter((r) => r.status === 202);
    const refused = results.filter((r) => r.status === 402);
    const others = results.filter((r) => r.status !== 202 && r.status !== 402);
    summarise('statuses', results.map((r) => r.status).sort());
    summarise('elapsed ms for the 8 requests', elapsed);
    assert(accepted.length === 1, `exactly one charge accepted (got ${accepted.length})`);
    assert(refused.length === 7, `seven refused with 402 (got ${refused.length})`);
    assert(others.length === 0, `no unexpected statuses (${JSON.stringify(others.map((o) => o.body))})`);
    assert(
      refused.every((r) => (r.body as any)?.error?.code === 'INSUFFICIENT_CREDITS'),
      'refusals are INSUFFICIENT_CREDITS',
    );
    const balanceA = await balanceOf(userA.id);
    summarise('balance after', balanceA);
    assert(balanceA === 0, `balance is 0, never negative (got ${balanceA})`);
    const ledgerA = await ledgerOf(userA.id);
    assert(ledgerA.filter((t) => t.kind === 'deduct').length === 1, 'exactly one deduct row in the ledger');
    assert(ledgerA.filter((t) => t.kind === 'refund').length === 0, 'no refund rows');
    const { data: jobsA } = await adminDb.from('generation_jobs').select('id').eq('user_id', userA.id);
    assert((jobsA ?? []).length === 1, `exactly one job row (got ${(jobsA ?? []).length})`);
    pass('8 simultaneous charges on a 1-credit balance -> 1 charge, 7 refusals, balance 0, one ledger row, one job');

    // ------------------------------------------------------------------
    step('B. same scene, same idempotency key, 6 simultaneous requests');
    const userB = await createUser(base, 'idem');
    const projectB = await newProject(base, userB.token, 'Race B');
    const sceneB = await newScene(base, userB.token, projectB.id, 'Mona looks up at a neon sign in the rain.');
    const balanceBBefore = await balanceOf(userB.id);
    const key = `idem-${sceneB.id}`;
    const sameKey = await Promise.all(
      Array.from({ length: 6 }, () =>
        api(base, `/api/scenes/${sceneB.id}/generate`, { method: 'POST', token: userB.token, body: { idempotencyKey: key } }),
      ),
    );
    summarise('statuses', sameKey.map((r) => r.status));
    const jobIds = new Set(sameKey.map((r) => (r.body as any)?.jobId));
    summarise('distinct job ids', [...jobIds]);
    assert(sameKey.every((r) => r.status === 202), 'every replay is accepted');
    assert(jobIds.size === 1, `all six resolve to one job (got ${jobIds.size})`);
    assert((sameKey.filter((r) => (r.body as any).replayed === false)).length === 1, 'exactly one request did the real work');
    const balanceB = await balanceOf(userB.id);
    summarise('balance', { before: balanceBBefore, after: balanceB });
    assert(balanceB === balanceBBefore - 1, 'charged exactly once');
    const ledgerB = await ledgerOf(userB.id);
    assert(ledgerB.filter((t) => t.kind === 'deduct').length === 1, 'one deduct row');
    const { data: jobsB } = await adminDb.from('generation_jobs').select('id').eq('user_id', userB.id);
    assert((jobsB ?? []).length === 1, 'one job row');
    pass('6 simultaneous identical requests -> one job, one charge, five replays');

    // ------------------------------------------------------------------
    step('C. same scene, different idempotency keys, 5 simultaneous requests');
    const userC = await createUser(base, 'busy');
    const projectC = await newProject(base, userC.token, 'Race C');
    const sceneC = await newScene(base, userC.token, projectC.id, 'Mona steps off a tram into the night market.');
    const balanceCBefore = await balanceOf(userC.id);
    const busy = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        api(base, `/api/scenes/${sceneC.id}/generate`, { method: 'POST', token: userC.token, body: { idempotencyKey: `busy-${i}-${sceneC.id}` } }),
      ),
    );
    summarise('statuses', busy.map((r) => r.status).sort());
    const okC = busy.filter((r) => r.status === 202);
    const conflictC = busy.filter((r) => r.status === 409);
    assert(okC.length === 1, `one accepted (got ${okC.length})`);
    assert(conflictC.length === 4, `four refused as SCENE_BUSY (got ${conflictC.length})`);
    assert(conflictC.every((r) => (r.body as any).error.code === 'SCENE_BUSY'), 'refusal code is SCENE_BUSY');
    const balanceC = await balanceOf(userC.id);
    summarise('balance', { before: balanceCBefore, after: balanceC });
    assert(balanceC === balanceCBefore - 1, 'charged exactly once for the scene');
    const { data: jobsC } = await adminDb.from('generation_jobs').select('id').eq('user_id', userC.id);
    assert((jobsC ?? []).length === 1, 'one job row for the scene');
    pass('5 simultaneous generates on one scene -> one job, one charge, four SCENE_BUSY refusals');

    // ------------------------------------------------------------------
    step('D. direct DB-level race: 20 parallel deduct_credits calls on a 3-credit balance');
    const userD = await createUser(base, 'db');
    await adminDb.from('credit_accounts').update({ credits_balance: 3 }).eq('user_id', userD.id);
    const calls = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        adminDb.rpc('deduct_credits', {
          p_user_id: userD.id,
          p_amount: 1,
          p_idempotency_key: `db-race-${i}`,
          p_scene_id: null,
          p_job_id: null,
          p_reason: 'direct race test',
        }),
      ),
    );
    const ok = calls.filter((c) => !c.error);
    const failed = calls.filter((c) => c.error);
    summarise('succeeded', ok.length);
    summarise('refused', failed.length);
    assert(ok.length === 3, `exactly 3 charges succeeded (got ${ok.length})`);
    assert(failed.length === 17, `17 refused (got ${failed.length})`);
    const balanceD = await balanceOf(userD.id);
    assert(balanceD === 0, `balance 3 -> 0 (got ${balanceD})`);
    const ledgerD = await ledgerOf(userD.id);
    assert(ledgerD.filter((t) => t.kind === 'deduct').length === 3, 'three deduct rows, no more');
    pass('20 simultaneous deduct_credits calls on 3 credits -> 3 succeed, 17 refused, balance 0');

    console.log('\nCONCURRENCY: ALL CHECKS PASSED');
  } finally {
    await server.stop();
  }
}

main().catch((err) => {
  console.error('\nCONCURRENCY FAILED:', err);
  process.exit(1);
});
