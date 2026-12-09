import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../config.js';
import { ProviderConfigError, ProviderFailure, probeVideo } from './media.js';
import type { VideoGenerationProvider, VideoGenerationRequest, VideoGenerationResult } from './types.js';

export interface HuggingFaceOptions {
  token?: string;
  model: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  ffprobePath?: string;
}

/**
 * Hugging Face Inference API engine. The text-to-video endpoint answers with
 * the encoded video itself rather than a job, so this provider writes the
 * response body straight to disk and reads it back with ffprobe.
 *
 * Text-to-video models on the Inference API do not take reference stills, so
 * supportsReferenceImages is false: the generation service knows the character
 * stills will not reach the engine.
 */
export class HuggingFaceVideoProvider implements VideoGenerationProvider {
  readonly name = 'huggingface';
  readonly supportsReferenceImages = false;

  private readonly token?: string;
  private readonly model: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly ffprobePath: string;

  constructor(options: Partial<HuggingFaceOptions> = {}) {
    this.token = options.token ?? config.HF_TOKEN;
    this.model = options.model ?? config.HF_MODEL;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? config.PROVIDER_TIMEOUT_MS;
    this.ffprobePath = options.ffprobePath ?? config.FFPROBE_PATH;
  }

  async generate(request: VideoGenerationRequest): Promise<VideoGenerationResult> {
    if (!this.token) throw new ProviderConfigError('huggingface', ['HF_TOKEN']);

    const res = await this.fetchImpl(
      `https://api-inference.huggingface.co/models/${this.model}`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.token}`,
          'content-type': 'application/json',
          accept: 'video/mp4',
        },
        body: JSON.stringify({
          inputs: request.prompt,
          parameters: { seed: request.seed },
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      },
    );

    const contentType = res.headers.get('content-type') ?? '';
    if (!res.ok || contentType.includes('application/json')) {
      const text = await res.text();
      throw new ProviderFailure(
        res.status === 503 ? 'PROVIDER_BUSY' : 'PROVIDER_REJECTED',
        `huggingface refused the job (http ${res.status}): ${text.slice(0, 300)}`,
      );
    }

    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.byteLength < 1000) {
      throw new ProviderFailure('EMPTY_OUTPUT', 'huggingface returned a file that is too small');
    }

    const dir = await mkdtemp(join(tmpdir(), 'hf-video-'));
    await mkdir(dir, { recursive: true });
    const path = join(dir, `scene-${request.seed}.mp4`);
    await writeFile(path, bytes);

    try {
      const info = await probeVideo(path, this.ffprobePath);
      return {
        filePath: path,
        mimeType: 'video/mp4',
        durationSec: info.duration,
        width: info.width,
        height: info.height,
        providerJobRef: `huggingface:${this.model}:${request.seed}`,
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
