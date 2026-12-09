/**
 * Proves the merge machinery before any of it is wired into a job:
 * generate N mock shots, merge them, and check the file that comes out.
 * No key, no network, no money.
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockVideoProvider } from '../src/providers/mock.js';
import { mergeShots, planShots, probeVideo, LONG_VIDEO_SECONDS } from '../src/services/video-chain.js';

const provider = new MockVideoProvider();
const dir = await mkdtemp(join(tmpdir(), 'chain-verify-'));

const plan = planShots(LONG_VIDEO_SECONDS, 5);
console.log(`shot plan: ${plan.length} shots x ${plan[0]}s = ${LONG_VIDEO_SECONDS}s`);

const paths: string[] = [];
for (let i = 0; i < plan.length; i += 1) {
  const result = await provider.generate({
    prompt: `PRODUCTION PROMPT (vertical 9:16, ${plan[i]}s, single shot) SUBJECT: shot ${i + 1} of ${plan.length}`,
    aspectRatio: '9:16',
    durationSec: plan[i] as 5 | 10,
    referenceImages: [],
    seed: 1000 + i,
  });
  paths.push(result.filePath);
  console.log(`  shot ${i + 1}: ${result.durationSec}s ${result.width}x${result.height}`);
}

const outPath = join(dir, 'chain-30s.mp4');
const merged = await mergeShots(paths, outPath, { width: 720, height: 1280 });
const info = await probeVideo(merged.outPath);
console.log(`merged: ${merged.durationSec}s ${merged.width}x${merged.height} ${(merged.bytes / 1024 / 1024).toFixed(2)} MB`);

const checks: Array<[string, boolean]> = [
  ['duration is 30s (+/- 0.6)', Math.abs(merged.durationSec - LONG_VIDEO_SECONDS) <= 0.6],
  ['still vertical 720x1280', merged.width === 720 && merged.height === 1280],
  ['carries an audio track', info.hasAudio],
  ['file is not empty', merged.bytes > 100_000],
];
let failed = 0;
for (const [name, ok] of checks) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failed += 1;
}
console.log(`\n${checks.length - failed}/${checks.length} passed  (${merged.outPath})`);
process.exit(failed === 0 ? 0 : 1);
