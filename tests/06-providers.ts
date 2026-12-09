/**
 * Provider layer tests.
 *
 * No network and no keys: every engine is driven through an injected fetch, so
 * these tests prove the request each engine sends, how a queued job is polled,
 * how the finished mp4 is pulled back and measured, and that a missing key or
 * an engine error fails loudly instead of falling back to another engine.
 *
 *   npm run test:providers
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { FalVideoProvider } from '../src/providers/fal.js';
import { HuggingFaceVideoProvider } from '../src/providers/huggingface.js';
import { ReplicateVideoProvider } from '../src/providers/replicate.js';
import { configuredProviderNames, providerNames } from '../src/providers/index.js';
import type { VideoGenerationRequest } from '../src/providers/types.js';

const exec = promisify(execFile);
const results: { name: string; ok: boolean; detail?: string }[] = [];

function check(name: string, ok: boolean, detail?: string) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail && !ok ? ` :: ${detail}` : ''}`);
}

function eq(actual: unknown, expected: unknown, name: string) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
}

/** A real, tiny mp4 the engines can "return", so ffprobe sees a real file. */
async function makeSampleVideo(dir: string): Promise<Buffer> {
  const path = join(dir, 'sample.mp4');
  await exec('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'color=c=0x203040:s=320x568:d=1:r=24',
    '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', path,
  ]);
  return readFile(path);
}

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
}

/** A fetch that replays a scripted set of responses and records every call. */
function scriptedFetch(
  calls: Call[],
  handler: (call: Call) => { status: number; body?: any; bytes?: Buffer; contentType?: string },
): typeof fetch {
  return (async (input: any, init: any = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = String(v);
    let body: any = undefined;
    if (typeof init.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const call: Call = { url, method: (init.method ?? 'GET').toUpperCase(), headers, body };
    calls.push(call);
    const out = handler(call);
    const bytes = out.bytes;
    const payload: BodyInit = bytes ? new Uint8Array(bytes) : JSON.stringify(out.body ?? {});
    return new Response(payload, {
      status: out.status,
      headers: { 'content-type': out.contentType ?? (bytes ? 'video/mp4' : 'application/json') },
    });
  }) as unknown as typeof fetch;
}

const request: VideoGenerationRequest = {
  prompt: 'Yara stands on a Cairo rooftop at sunset, slow head turn, quiet smile.',
  aspectRatio: '9:16',
  durationSec: 5,
  referenceImages: [
    { id: 'r1', label: 'ref', storagePath: 'a/b.png', mimeType: 'image/png', localPath: '/tmp/provider-test-ref.png' },
  ],
  seed: 4242,
};

async function main() {
  const dir = await mkdtemp(join(tmpdir(), 'provider-test-'));
  const { writeFile } = await import('node:fs/promises');
  await writeFile('/tmp/provider-test-ref.png', Buffer.from('89504e470d0a1a0a', 'hex'));
  const sample = await makeSampleVideo(dir);
  const noSleep = async () => {};

  // --- registry -----------------------------------------------------------
  eq(providerNames(), ['mock', 'fal', 'replicate', 'huggingface'], 'registry lists every engine');
  check(
    'only the mock engine is ready without keys',
    JSON.stringify(configuredProviderNames()) === JSON.stringify(['mock']),
    `ready=${JSON.stringify(configuredProviderNames())}`,
  );

  // --- fal ----------------------------------------------------------------
  {
    const calls: Call[] = [];
    const fetchImpl = scriptedFetch(calls, (call) => {
      if (call.url.includes('/status')) {
        const seen = calls.filter((c) => c.url.includes('/status')).length;
        return { status: 200, body: { status: seen < 2 ? 'IN_PROGRESS' : 'COMPLETED' } };
      }
      if (call.url.startsWith('https://cdn.example/')) return { status: 200, bytes: sample };
      if (call.method === 'GET') return { status: 200, body: { video: { url: 'https://cdn.example/out.mp4' } } };
      return { status: 200, body: { request_id: 'req-1', status_url: 'https://queue.fal.run/m/requests/req-1/status', response_url: 'https://queue.fal.run/m/requests/req-1' } };
    });
    const provider = new FalVideoProvider({ key: 'k', model: 'fal-ai/kling-video/v2/master/text-to-video', fetchImpl, sleepImpl: noSleep });
    const out = await provider.generate(request);
    const submit = calls[0];
    eq(submit.url, 'https://queue.fal.run/fal-ai/kling-video/v2/master/text-to-video', 'fal posts to the queue model path');
    eq(submit.headers.authorization, 'Key k', 'fal sends the Key authorization header');
    eq(submit.body.aspect_ratio, '9:16', 'fal forwards the aspect ratio');
    eq(submit.body.duration, '5', 'fal sends the duration as a string');
    check('fal sends the reference still as a data uri', String(submit.body.image_url).startsWith('data:image/png;base64,'), String(submit.body.image_url).slice(0, 40));
    eq(calls.filter((c) => c.url.includes('/status')).length, 2, 'fal polls until the job completes');
    eq(out.width, 320, 'fal result width comes from the downloaded file');
    eq(out.height, 568, 'fal result height comes from the downloaded file');
    check('fal result duration is measured, not assumed', Math.abs(out.durationSec - 1) < 0.2, `got ${out.durationSec}`);
    eq(out.providerJobRef, 'fal:req-1', 'fal keeps the request id as the provider ref');
    await out.cleanup();
  }

  {
    const calls: Call[] = [];
    const fetchImpl = scriptedFetch(calls, () => ({ status: 422, body: { detail: 'prompt rejected by safety filter' } }));
    const provider = new FalVideoProvider({ key: 'k', model: 'm', fetchImpl, sleepImpl: noSleep });
    let code = '';
    try {
      await provider.generate(request);
    } catch (err: any) {
      code = err.code ?? 'NO_CODE';
      check('fal rejection keeps the engine message', String(err.message).includes('safety filter'), err.message);
    }
    eq(code, 'PROVIDER_REJECTED', 'fal rejection surfaces as PROVIDER_REJECTED');
  }

  {
    const provider = new FalVideoProvider({ key: undefined, model: 'm', fetchImpl: scriptedFetch([], () => ({ status: 200, body: {} })) });
    let code = '';
    try {
      await provider.generate(request);
    } catch (err: any) {
      code = err.code;
    }
    eq(code, 'PROVIDER_NOT_CONFIGURED', 'fal without a key refuses instead of falling back');
  }

  // --- replicate ----------------------------------------------------------
  {
    const calls: Call[] = [];
    const fetchImpl = scriptedFetch(calls, (call) => {
      if (call.method === 'POST') {
        return { status: 201, body: { id: 'pred-9', status: 'starting', urls: { get: 'https://api.replicate.com/v1/predictions/pred-9' } } };
      }
      if (call.url.startsWith('https://api.replicate.com/')) {
        return { status: 200, body: { id: 'pred-9', status: 'succeeded', output: ['https://delivery.example/video.mp4'] } };
      }
      return { status: 200, bytes: sample };
    });
    const provider = new ReplicateVideoProvider({ token: 't', model: 'minimax/video-01', fetchImpl, sleepImpl: noSleep });
    const out = await provider.generate(request);
    eq(calls[0].url, 'https://api.replicate.com/v1/models/minimax/video-01/predictions', 'replicate posts to the model predictions endpoint');
    eq(calls[0].headers.authorization, 'Bearer t', 'replicate sends the bearer token');
    eq(calls[0].body.input.duration, 5, 'replicate forwards the duration');
    check('replicate sends the reference still as a data uri', String(calls[0].body.input.image).startsWith('data:image/png;base64,'), '');
    eq(calls.filter((c) => c.url.includes('/predictions/pred-9')).length, 1, 'replicate polls the prediction url');
    eq(out.providerJobRef, 'replicate:pred-9', 'replicate keeps the prediction id');
    await out.cleanup();
  }

  {
    const calls: Call[] = [];
    const fetchImpl = scriptedFetch(calls, (call) => {
      if (call.method === 'POST') return { status: 201, body: { id: 'p2', status: 'starting', urls: { get: 'https://api.replicate.com/v1/predictions/p2' } } };
      return { status: 200, body: { id: 'p2', status: 'failed', error: 'engine crashed' } };
    });
    const provider = new ReplicateVideoProvider({ token: 't', model: 'm', fetchImpl, sleepImpl: noSleep });
    let code = '';
    try {
      await provider.generate(request);
    } catch (err: any) {
      code = err.code;
    }
    eq(code, 'PROVIDER_FAILED', 'a failed prediction surfaces as PROVIDER_FAILED');
  }

  // --- huggingface --------------------------------------------------------
  {
    const calls: Call[] = [];
    const fetchImpl = scriptedFetch(calls, (call) => {
      if (call.method === 'POST') return { status: 200, bytes: sample };
      return { status: 404, body: {} };
    });
    const provider = new HuggingFaceVideoProvider({ token: 'h', model: 'Lightricks/LTX-Video', fetchImpl });
    const out = await provider.generate(request);
    eq(calls[0].url, 'https://api-inference.huggingface.co/models/Lightricks/LTX-Video', 'huggingface posts to the model endpoint');
    eq(calls[0].headers.authorization, 'Bearer h', 'huggingface sends the bearer token');
    eq(calls[0].body.inputs, request.prompt, 'huggingface sends the prompt as inputs');
    eq(out.width, 320, 'huggingface result is measured with ffprobe');
    eq(provider.supportsReferenceImages, false, 'huggingface declares that it ignores reference stills');
    await out.cleanup();
  }

  {
    const calls: Call[] = [];
    const fetchImpl = scriptedFetch(calls, () => ({ status: 503, body: { error: 'Model is currently loading' }, contentType: 'application/json' }));
    const provider = new HuggingFaceVideoProvider({ token: 'h', model: 'm', fetchImpl });
    let code = '';
    try {
      await provider.generate(request);
    } catch (err: any) {
      code = err.code;
    }
    eq(code, 'PROVIDER_BUSY', 'a loading model surfaces as PROVIDER_BUSY');
  }

  await rm(dir, { recursive: true, force: true });
  await rm('/tmp/provider-test-ref.png', { force: true });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error('provider tests crashed', err);
  process.exit(1);
});
