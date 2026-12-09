import assert from 'node:assert/strict';
import { buildShotPlan, sequenceContext } from '../src/services/sequence.js';

const results: Array<[string, boolean, string]> = [];
const check = async (name: string, fn: () => Promise<void> | void) => {
  try {
    await fn();
    results.push([name, true, '']);
  } catch (error) {
    results.push([name, false, error instanceof Error ? error.message : String(error)]);
  }
};

await check('30s splits into 6 shots of 5s', () => {
  const plan = buildShotPlan({ idea: 'x', aspectRatio: '9:16', totalSeconds: 30, shotSeconds: 5 });
  assert.equal(plan.length, 6);
  assert.deepEqual(plan.map((p) => p.durationSec), [5, 5, 5, 5, 5, 5]);
  assert.equal(plan.reduce((sum, p) => sum + p.durationSec, 0), 30);
});

await check('30s splits into 3 shots of 10s', () => {
  const plan = buildShotPlan({ idea: 'x', aspectRatio: '9:16', totalSeconds: 30, shotSeconds: 10 });
  assert.equal(plan.length, 3);
  assert.equal(plan.reduce((sum, p) => sum + p.durationSec, 0), 30);
});

await check('every beat is different so the chain progresses', () => {
  const plan = buildShotPlan({ idea: 'x', aspectRatio: '16:9', totalSeconds: 30, shotSeconds: 5 });
  assert.equal(new Set(plan.map((p) => p.beat)).size, plan.length);
});

await check('the first shot sets the look, later shots continue it', () => {
  const plan = buildShotPlan({ idea: 'يارا تحط الطبق', aspectRatio: '9:16', totalSeconds: 30, shotSeconds: 5 });
  const first = sequenceContext({ idea: 'يارا تحط الطبق', plan, shot: plan[0], hasPreviousFrame: false });
  assert.ok(first.includes('shot 1 of 6'));
  assert.ok(first.includes('FIRST SHOT'));
  const third = sequenceContext({
    idea: 'يارا تحط الطبق',
    plan,
    shot: plan[2],
    previousPrompt: 'She lifts the plate.',
    hasPreviousFrame: true,
  });
  assert.ok(third.includes('shot 3 of 6'));
  assert.ok(third.includes('She lifts the plate.'));
  assert.ok(third.includes('final frame is attached'));
  assert.ok(third.includes('Do not cut to a new location'));
});

await check('an uneven split is refused rather than fudged', () => {
  assert.throws(() => buildShotPlan({ idea: 'x', aspectRatio: '9:16', totalSeconds: 25, shotSeconds: 10 }));
});


// second pass: per-shot enhancer inputs
import { shotEnhancerInput } from '../src/services/sequence.js';
import type { ReferenceImage } from '../src/providers/types.js';

const base = {
  idea: 'يارا تحط الطبق على الرف الخشبي وتطلع برة الورشة.',
  characterBible: 'يارا، ٢٨ سنة، شعر كيرلي بني محمر.',
  visualStyle: 'ضوء طبيعي ناعم، ألوان ترابية.',
  aspectRatio: '9:16' as const,
  referenceImages: [
    { id: 'ref-1', label: 'يارا', storagePath: 'refs/1.jpg', mimeType: 'image/jpeg' },
  ] as ReferenceImage[],
};
const chain = buildShotPlan({ idea: base.idea, aspectRatio: '9:16', totalSeconds: 30, shotSeconds: 5 });

const frame: ReferenceImage = {
  id: 'frame-1',
  label: 'last frame of shot 1',
  storagePath: 'frames/shot-1.jpg',
  mimeType: 'image/jpeg',
};

await check('shot 1 input names its place and carries only character stills', () => {
  const firstShot = shotEnhancerInput({ base, plan: chain, shot: chain[0] });
  assert.ok(firstShot.idea.includes('shot 1 of 6'));
  assert.equal(firstShot.durationSec, 5);
  assert.equal(firstShot.referenceImages.length, 1);
});

await check("shot 2 inherits shot 1's prompt and last frame", () => {
  const secondShot = shotEnhancerInput({
    base,
    plan: chain,
    shot: chain[1],
    previous: { prompt: 'She lifts the plate.', frame },
  });
  assert.ok(secondShot.idea.includes('shot 2 of 6'));
  assert.ok(secondShot.idea.includes('She lifts the plate.'));
  assert.equal(secondShot.referenceImages.length, 2);
  assert.equal(secondShot.referenceImages[1].id, 'frame-1');
});

let failed = 0;
for (const [name, ok, detail] of results) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  -> ${detail}`}`);
  if (!ok) failed += 1;
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed === 0 ? 0 : 1);
