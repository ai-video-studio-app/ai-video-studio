import { rm } from 'node:fs/promises';
import { config } from '../config.js';
import {
  ProviderConfigError,
  ProviderFailure,
  dataUri,
  describeError,
  downloadVideo,
  jsonFetch,
  probeVideo,
  sleep,
} from './media.js';
import type { VideoGenerationProvider, VideoGenerationRequest, VideoGenerationResult } from './types.js';

export interface FalOptions {
  key?: string;
  model: string;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  ffprobePath?: string;
}

/**
 * fal.ai queue engine (Kling, Veo, Hailuo and friends all sit behind it).
 * Submit to the queue, poll the request until it completes, then pull the
 * finished mp4 and read it back with ffprobe before handing it on.
 */
export class FalVideoProvider implements VideoGenerationProvider {
  readonly name = 'fal';
  readonly supportsReferenceImages = true;

  private readonly key?: string;
  private readonly model: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly pollTimeoutMs: number;
  private readonly ffprobePath: string;

  constructor(options: Partial<FalOptions> = {}) {
    this.key = options.key ?? config.FAL_KEY;
    this.model = options.model ?? config.FAL_MODEL;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleepImpl = options.sleepImpl ?? sleep;
    this.timeoutMs = options.timeoutMs ?? config.PROVIDER_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? config.PROVIDER_POLL_INTERVAL_MS;
    this.pollTimeoutMs = options.pollTimeoutMs ?? config.PROVIDER_POLL_TIMEOUT_MS;
    this.ffprobePath = options.ffprobePath ?? config.FFPROBE_PATH;
  }

  async generate(request: VideoGenerationRequest): Promise<VideoGenerationResult> {
    if (!this.key) throw new ProviderConfigError('fal', ['FAL_KEY']);

    const body: Record<string, unknown> = {
      prompt: request.prompt,
      aspect_ratio: request.aspectRatio,
      duration: String(request.durationSec),
      seed: request.seed,
    };
    const ref = request.referenceImages.find((r) => r.localPath);
    if (ref?.localPath) body.image_url = await dataUri(ref.localPath, ref.mimeType);

    const submit = await jsonFetch(
      this.fetchImpl,
      `https://queue.fal.run/${this.model}`,
      {
        method: 'POST',
        headers: { authorization: `Key ${this.key}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      this.timeoutMs,
    );
    if (submit.status >= 300 || !submit.body?.request_id) {
      throw new ProviderFailure('PROVIDER_REJECTED', `fal rejected the job: ${describeError(submit.body)}`);
    }

    const requestId = String(submit.body.request_id);
    const statusUrl =
      submit.body.status_url ?? `https://queue.fal.run/${this.model}/requests/${requestId}/status`;
    const responseUrl =
      submit.body.response_url ?? `https://queue.fal.run/${this.model}/requests/${requestId}`;

    const deadline = Date.now() + this.pollTimeoutMs;
    for (;;) {
      const poll = await jsonFetch(
        this.fetchImpl,
        statusUrl,
        { headers: { authorization: `Key ${this.key}` } },
        this.timeoutMs,
      );
      if (poll.status >= 300) {
        throw new ProviderFailure('PROVIDER_FAILED', `fal status failed: ${describeError(poll.body)}`);
      }
      const status = String(poll.body?.status ?? '').toUpperCase();
      if (status === 'COMPLETED') break;
      if (status === 'FAILED' || status === 'ERROR' || status === 'CANCELLED') {
        throw new ProviderFailure('PROVIDER_FAILED', `fal job ${requestId} ended as ${status}`);
      }
      if (Date.now() > deadline) {
        throw new ProviderFailure('PROVIDER_TIMEOUT', `fal job ${requestId} did not finish in time`);
      }
      await this.sleepImpl(this.pollIntervalMs);
    }

    const result = await jsonFetch(
      this.fetchImpl,
      responseUrl,
      { headers: { authorization: `Key ${this.key}` } },
      this.timeoutMs,
    );
    if (result.status >= 300) {
      throw new ProviderFailure('PROVIDER_FAILED', `fal result failed: ${describeError(result.body)}`);
    }
    const url: string | undefined =
      result.body?.video?.url ?? result.body?.output?.video?.url ?? firstVideoUrl(result.body);
    if (!url) throw new ProviderFailure('PROVIDER_FAILED', 'fal returned no video url');

    const { path, dir } = await downloadVideo(url, this.fetchImpl, this.timeoutMs);
    try {
      const info = await probeVideo(path, this.ffprobePath);
      return {
        filePath: path,
        mimeType: 'video/mp4',
        durationSec: info.duration,
        width: info.width,
        height: info.height,
        providerJobRef: `fal:${requestId}`,
        cleanup: async () => {
          await rm(dir, { recursive: true, force: true });
        },
      };
    } catch (err) {
      await rm(dir, { recursive: true, force: true });
      throw err;
    }
  }
}

/** Engines differ slightly in where the mp4 sits; find the first video url. */
export function firstVideoUrl(node: unknown): string | undefined {
  if (typeof node === 'string') return /\.mp4(\?|$)/.test(node) ? node : undefined;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = firstVideoUrl(item);
      if (found) return found;
    }
    return undefined;
  }
  if (node && typeof node === 'object') {
    for (const value of Object.values(node as Record<string, unknown>)) {
      const found = firstVideoUrl(value);
      if (found) return found;
    }
  }
  return undefined;
}
