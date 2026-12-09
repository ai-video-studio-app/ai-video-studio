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
import { firstVideoUrl } from './fal.js';
import type { VideoGenerationProvider, VideoGenerationRequest, VideoGenerationResult } from './types.js';

export interface ReplicateOptions {
  token?: string;
  model: string;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  ffprobePath?: string;
}

/**
 * Replicate engine. Uses the model-scoped predictions endpoint
 * (POST /v1/models/{owner}/{name}/predictions), which is what current
 * Replicate models such as minimax/video-01 expose, then polls the
 * prediction until it succeeds.
 */
export class ReplicateVideoProvider implements VideoGenerationProvider {
  readonly name = 'replicate';
  readonly supportsReferenceImages = true;

  private readonly token?: string;
  private readonly model: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly pollTimeoutMs: number;
  private readonly ffprobePath: string;

  constructor(options: Partial<ReplicateOptions> = {}) {
    this.token = options.token ?? config.REPLICATE_API_TOKEN;
    this.model = options.model ?? config.REPLICATE_MODEL;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleepImpl = options.sleepImpl ?? sleep;
    this.timeoutMs = options.timeoutMs ?? config.PROVIDER_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? config.PROVIDER_POLL_INTERVAL_MS;
    this.pollTimeoutMs = options.pollTimeoutMs ?? config.PROVIDER_POLL_TIMEOUT_MS;
    this.ffprobePath = options.ffprobePath ?? config.FFPROBE_PATH;
  }

  async generate(request: VideoGenerationRequest): Promise<VideoGenerationResult> {
    if (!this.token) throw new ProviderConfigError('replicate', ['REPLICATE_API_TOKEN']);

    const input: Record<string, unknown> = {
      prompt: request.prompt,
      aspect_ratio: request.aspectRatio,
      duration: request.durationSec,
      seed: request.seed,
    };
    const ref = request.referenceImages.find((r) => r.localPath);
    if (ref?.localPath) input.image = await dataUri(ref.localPath, ref.mimeType);

    const headers = {
      authorization: `Bearer ${this.token}`,
      'content-type': 'application/json',
      prefer: 'wait=5',
    };
    const submit = await jsonFetch(
      this.fetchImpl,
      `https://api.replicate.com/v1/models/${this.model}/predictions`,
      { method: 'POST', headers, body: JSON.stringify({ input }) },
      this.timeoutMs,
    );
    if (submit.status >= 300 || !submit.body?.id) {
      throw new ProviderFailure(
        'PROVIDER_REJECTED',
        `replicate rejected the job: ${describeError(submit.body)}`,
      );
    }

    const id = String(submit.body.id);
    const pollUrl: string = submit.body?.urls?.get ?? `https://api.replicate.com/v1/predictions/${id}`;
    let prediction = submit.body;
    const deadline = Date.now() + this.pollTimeoutMs;

    for (;;) {
      const status = String(prediction?.status ?? '');
      if (status === 'succeeded') break;
      if (status === 'failed' || status === 'canceled') {
        throw new ProviderFailure('PROVIDER_FAILED', `replicate job ${id} ended as ${status}`);
      }
      if (Date.now() > deadline) {
        throw new ProviderFailure('PROVIDER_TIMEOUT', `replicate job ${id} did not finish in time`);
      }
      await this.sleepImpl(this.pollIntervalMs);
      const poll = await jsonFetch(this.fetchImpl, pollUrl, { headers }, this.timeoutMs);
      if (poll.status >= 300) {
        throw new ProviderFailure(
          'PROVIDER_FAILED',
          `replicate status failed: ${describeError(poll.body)}`,
        );
      }
      prediction = poll.body;
    }

    const url = firstVideoUrl(prediction?.output);
    if (!url) throw new ProviderFailure('PROVIDER_FAILED', 'replicate returned no video url');

    const { path, dir } = await downloadVideo(url, this.fetchImpl, this.timeoutMs);
    try {
      const info = await probeVideo(path, this.ffprobePath);
      return {
        filePath: path,
        mimeType: 'video/mp4',
        durationSec: info.duration,
        width: info.width,
        height: info.height,
        providerJobRef: `replicate:${id}`,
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
