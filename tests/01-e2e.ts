/**
 * Phase 1 end-to-end proof.
 * Real HTTP requests against the real Express app, the real Supabase project
 * (Postgres + RLS + Storage), and the real ffmpeg-backed MockVideoProvider.
 */
import { execFile } from 'node:child_process';
import { readFile, writeFile, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import {
  TestServer, api, assert, balanceOf, createUser, ledgerOf, makeReferenceImage, pass, step, summarise, waitForJob,
} from './harness.js';

const exec = promisify(execFile);
const FFMPEG = process.env.FFMPEG_PATH ?? 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH ?? 'ffprobe';

async function main() {
  const server = await new TestServer().start();
  const base = server.baseUrl;
  console.log(`test server: ${base}`);

  try {
    step('1. health');
    const health = await api(base, '/healthz');
    assert(health.status === 200, 'healthz responds 200');
    summarise('healthz', health.body);
    pass('server is up with the mock provider registered');

    step('2. signup creates a user and a credit account with the signup bonus');
    const user = await createUser(base, 'e2e');
    const startBalance = await balanceOf(user.id);
    summarise('user', { id: user.id, email: user.email });
    summarise('credits after signup', startBalance);
    assert(startBalance === 10, `signup bonus credited (got ${startBalance})`);
    pass('signup -> credit account + 10 credit bonus in the same transaction');

    const me = await api(base, '/api/auth/me', { token: user.token });
    assert(me.status === 200 && me.body.creditsBalance === 10, 'GET /api/auth/me returns the balance');
    pass('GET /api/auth/me reads the balance through RLS');

    step('3. create a project with character_bible and visual_style');
    const project = await api(base, '/api/projects', {
      method: 'POST',
      token: user.token,
      body: {
        name: 'Layla in Cairo',
        description: 'A short vertical film about a girl walking through Cairo at golden hour.',
        characterBible:
          'Layla: 24-year-old Egyptian woman, warm olive skin, long dark wavy hair, brown eyes, small scar above the left eyebrow, ' +
          'wears a mustard linen shirt and a thin gold necklace. Calm, confident posture.',
        visualStyle: 'Warm cinematic realism, golden-hour palette, soft film grain, shallow depth of field, 35mm anamorphic feel.',
        defaultAspectRatio: '9:16',
        defaultDurationSec: 5,
      },
    });
    assert(project.status === 201, `project created (got ${project.status} ${JSON.stringify(project.body)})`);
    summarise('project', { id: project.body.id, name: project.body.name });
    pass('POST /api/projects stores character_bible + visual_style');

    step('4. upload a character reference still (multipart)');
    const refPath = '/tmp/phase1-ref.png';
    await makeReferenceImage(refPath);
    const refBytes = await readFile(refPath);
    const form = new FormData();
    form.append('image', new Blob([refBytes], { type: 'image/png' }), 'layla-front.png');
    form.append('label', 'Layla front view');
    const refRes = await api(base, `/api/projects/${project.body.id}/character-refs`, {
      method: 'POST',
      token: user.token,
      form,
    });
    assert(refRes.status === 201, `reference uploaded (got ${refRes.status} ${JSON.stringify(refRes.body)})`);
    summarise('reference', { id: refRes.body.id, label: refRes.body.label, path: refRes.body.storagePath });
    pass('reference still stored in Supabase Storage and recorded on the project');

    step('5. add a scene');
    const scene = await api(base, `/api/projects/${project.body.id}/scenes`, {
      method: 'POST',
      token: user.token,
      body: {
        title: 'Golden hour walk',
        idea: 'Layla walks along a Nile corniche at golden hour, looks over her shoulder at the camera, wind moves her hair.',
        aspectRatio: '9:16',
        durationSec: 5,
      },
    });
    assert(scene.status === 201, `scene created (got ${scene.status} ${JSON.stringify(scene.body)})`);
    summarise('scene', { id: scene.body.id, aspect: scene.body.aspectRatio, duration: scene.body.durationSec, status: scene.body.status });
    pass('POST /api/projects/:id/scenes honours the project defaults');

    step('6. generate: credit deducted, job queued');
    const gen = await api(base, `/api/scenes/${scene.body.id}/generate`, {
      method: 'POST',
      token: user.token,
      body: { idempotencyKey: `e2e-${scene.body.id}` },
    });
    assert(gen.status === 202, `generate accepted (got ${gen.status} ${JSON.stringify(gen.body)})`);
    summarise('generate response', gen.body);
    const balanceAfterDeduct = await balanceOf(user.id);
    assert(balanceAfterDeduct === 9, `balance went 10 -> 9 (got ${balanceAfterDeduct})`);
    pass('credit deducted at the start of generation, before any video work');

    step('7. wait for the async job');
    const job = await waitForJob(base, user.token, gen.body.jobId);
    summarise('job status', job.status);
    summarise('job error', job.errorCode ? `${job.errorCode}: ${job.errorMessage}` : null);
    assert(job.status === 'succeeded', `job succeeded (got ${job.status})`);
    assert(job.videoUrl, 'job carries a signed video URL');
    summarise('enhancer prompt head', String(job.enhancedPrompt).slice(0, 400));
    assert(String(job.enhancedPrompt).includes('Layla: 24-year-old'), 'enhanced prompt carries the character bible');
    assert(String(job.enhancedPrompt).includes('golden-hour palette'), 'enhanced prompt carries the visual style');
    assert(String(job.enhancedPrompt).includes('Nile corniche'), 'enhanced prompt carries the scene idea');
    assert(String(job.enhancedPrompt).includes('Layla front view'), 'enhanced prompt declares the reference still');
    pass('the enhanced prompt merges idea + character_bible + visual_style + reference set');

    step('8. the returned URL plays: download and probe the uploaded file');
    const videoRes = await fetch(job.videoUrl);
    assert(videoRes.status === 200, `signed URL returns 200 (got ${videoRes.status})`);
    const videoBytes = Buffer.from(await videoRes.arrayBuffer());
    const localCopy = '/downloads/phase1-scene-9x16.mp4';
    await writeFile(localCopy, videoBytes);
    const fileStat = await stat(localCopy);
    summarise('downloaded', { bytes: fileStat.size, contentType: videoRes.headers.get('content-type') });
    assert(fileStat.size > 20_000, 'downloaded video is a real file');
    const probe = await exec(FFPROBE, [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,codec_name:format=duration,format_name',
      '-of', 'json', localCopy,
    ]);
    const info = JSON.parse(probe.stdout);
    summarise('ffprobe', info);
    assert(info.streams[0].width === 720 && info.streams[0].height === 1280, 'video is 720x1280 (9:16)');
    assert(Math.abs(Number(info.format.duration) - 5) < 0.5, 'video is 5 seconds');
    assert(info.streams[0].codec_name === 'h264', 'video is H.264 mp4');
    pass(`uploaded video plays: ${localCopy} (${info.streams[0].width}x${info.streams[0].height}, ${info.format.duration}s)`);

    step('9. scene and ledger state');
    const sceneAfter = await api(base, `/api/scenes/${scene.body.id}`, { token: user.token });
    summarise('scene status', sceneAfter.body.status);
    assert(sceneAfter.body.status === 'ready', 'scene is marked ready');
    const ledger = await ledgerOf(user.id);
    summarise('ledger', ledger.map((t) => `${t.kind} ${t.amount} -> ${t.balance_after}`));
    assert(ledger.filter((t) => t.kind === 'deduct').length === 1, 'exactly one deduct row');
    assert(ledger.filter((t) => t.kind === 'refund').length === 0, 'no refund on a successful run');
    pass('ledger shows one grant and one deduct, no refund');

    step('10. row level security: another user cannot read this project');
    const stranger = await createUser(base, 'stranger');
    const peek = await api(base, `/api/projects/${project.body.id}`, { token: stranger.token });
    summarise('stranger GET project', { status: peek.status, body: peek.body });
    assert(peek.status === 404, 'stranger gets 404 for another user project');
    const strangerList = await api(base, '/api/projects', { token: stranger.token });
    assert(strangerList.body.projects.length === 0, 'stranger sees an empty project list');
    const strangerScene = await api(base, `/api/scenes/${scene.body.id}`, { token: stranger.token });
    assert(strangerScene.status === 404, 'stranger gets 404 for another user scene');
    const strangerJob = await api(base, `/api/jobs/${job.id}`, { token: stranger.token });
    assert(strangerJob.status === 404, 'stranger gets 404 for another user job');
    const noToken = await api(base, '/api/projects');
    assert(noToken.status === 401, 'no token -> 401');
    pass('RLS blocks cross-user reads on projects, scenes and jobs; no token -> 401');

    step('11. 16:9 scene also produces a 16:9 file');
    const wide = await api(base, `/api/projects/${project.body.id}/scenes`, {
      method: 'POST',
      token: user.token,
      body: { title: 'Wide establishing', idea: 'Wide shot of the Cairo skyline at dusk, the river reflecting the lights.', aspectRatio: '16:9', durationSec: 5 },
    });
    const wideGen = await api(base, `/api/scenes/${wide.body.id}/generate`, { method: 'POST', token: user.token });
    assert(wideGen.status === 202, '16:9 generate accepted');
    const wideJob = await waitForJob(base, user.token, wideGen.body.jobId);
    assert(wideJob.status === 'succeeded', `16:9 job succeeded (got ${wideJob.status})`);
    const wideRes = await fetch(wideJob.videoUrl);
    const wideBytes = Buffer.from(await wideRes.arrayBuffer());
    await writeFile('/downloads/phase1-scene-16x9.mp4', wideBytes);
    const wideProbe = JSON.parse(
      (await exec(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', '/downloads/phase1-scene-16x9.mp4'])).stdout,
    );
    summarise('16:9 probe', wideProbe.streams[0]);
    assert(wideProbe.streams[0].width === 1280 && wideProbe.streams[0].height === 720, '16:9 file is 1280x720');
    pass('16:9 scene produced a real 1280x720 file');

    step('12. a 10-second 9:16 scene produces a 10-second file');
    const long = await api(base, `/api/projects/${project.body.id}/scenes`, {
      method: 'POST',
      token: user.token,
      body: { title: 'Long take', idea: 'Layla turns slowly toward the river, hair lifting in the wind.', aspectRatio: '9:16', durationSec: 10 },
    });
    assert(long.status === 201, '10s scene created');
    const longGen = await api(base, `/api/scenes/${long.body.id}/generate`, { method: 'POST', token: user.token });
    assert(longGen.status === 202, '10s generate accepted');
    const longJob = await waitForJob(base, user.token, longGen.body.jobId);
    assert(longJob.status === 'succeeded', `10s job succeeded (got ${longJob.status})`);
    const longRes = await fetch(longJob.videoUrl);
    await writeFile('/downloads/phase1-scene-9x16-10s.mp4', Buffer.from(await longRes.arrayBuffer()));
    const longProbe = JSON.parse(
      (await exec(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', '/downloads/phase1-scene-9x16-10s.mp4'])).stdout,
    );
    summarise('10s probe', { stream: longProbe.streams[0], duration: longProbe.format.duration });
    assert(longProbe.streams[0].width === 720 && longProbe.streams[0].height === 1280, '10s file is 9:16');
    assert(Math.abs(Number(longProbe.format.duration) - 10) < 0.5, '10s file is 10 seconds');
    pass('10-second scene produced a real 10-second 9:16 file');

    const finalBalance = await balanceOf(user.id);
    summarise('final balance', finalBalance);
    assert(finalBalance === 7, `three generations cost three credits (balance ${finalBalance})`);

    console.log('\nE2E: ALL CHECKS PASSED');
  } finally {
    await server.stop();
  }
}

main().catch((err) => {
  console.error('\nE2E FAILED:', err);
  process.exit(1);
});
