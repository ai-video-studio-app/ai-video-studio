import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { config } from '../config.js';
import type {
  DurationSec,
  VideoGenerationProvider,
  VideoGenerationRequest,
  VideoGenerationResult,
} from './types.js';

const exec = promisify(execFile);

export class MockProviderError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/**
 * MockVideoProvider
 * ----------------
 * A real encoder, not a stub: it takes the character reference still (or a
 * procedural still when a project has no reference images yet), applies a
 * slow Ken Burns zoom, burns the enhanced prompt on screen and writes an
 * H.264/AAC mp4 at exactly the requested aspect ratio and duration.
 *
 * That means the Flutter player, the storage path, the duration handling and
 * the credit cycle are all exercised against a genuine video file.
 *
 * Failure injection for the restore tests: a prompt containing the token
 * __FAIL__ (or MOCK_FORCE_FAIL=1 in the environment) fails the way a real
 * engine fails, so the restore path can be proven on demand.
 */
export class MockVideoProvider implements VideoGenerationProvider {
  readonly name = 'mock';
  readonly supportsReferenceImages = true;

  constructor(
    private readonly ffmpegPath: string = config.FFMPEG_PATH,
    private readonly ffprobePath: string = config.FFPROBE_PATH,
    private readonly shortSide: number = config.MOCK_WIDTH_SHORT_SIDE,
  ) {}

  async generate(request: VideoGenerationRequest): Promise<VideoGenerationResult> {
    if (config.MOCK_FORCE_FAIL === '1' || request.prompt.includes('__FAIL__')) {
      throw new MockProviderError(
        'PROVIDER_FAILED',
        'mock provider forced failure (simulated engine error)',
      );
    }

    if (config.MOCK_RENDER_DELAY_MS > 0) {
      await new Promise((resolve) => setTimeout(resolve, config.MOCK_RENDER_DELAY_MS));
    }

    const { width, height } = this.dimensions(request.aspectRatio);
    const dir = await mkdtemp(join(tmpdir(), 'mock-video-'));
    await mkdir(dir, { recursive: true });
    const outPath = join(dir, `scene-${request.seed}.mp4`);

    try {
      const still = await this.stillFor(request, dir, width, height);
      await this.encode({ still, outPath, width, height, durationSec: request.durationSec, request });

      const info = await this.probe(outPath);
      if (Math.abs(info.duration - request.durationSec) > 0.5) {
        throw new MockProviderError(
          'BAD_DURATION',
          `encoder produced ${info.duration}s, expected ${request.durationSec}s`,
        );
      }
      if (info.width !== width || info.height !== height) {
        throw new MockProviderError(
          'BAD_DIMENSIONS',
          `encoder produced ${info.width}x${info.height}, expected ${width}x${height}`,
        );
      }
      const fileStat = await stat(outPath);
      if (fileStat.size < 1000) {
        throw new MockProviderError('EMPTY_OUTPUT', 'encoder produced a file that is too small');
      }

      return {
        filePath: outPath,
        mimeType: 'video/mp4',
        durationSec: info.duration,
        width: info.width,
        height: info.height,
        providerJobRef: `mock_${request.seed}_${Date.now()}`,
        cleanup: async () => {
          await rm(dir, { recursive: true, force: true });
        },
      };
    } catch (err) {
      await rm(dir, { recursive: true, force: true });
      throw err;
    }
  }

  private dimensions(aspectRatio: '9:16' | '16:9') {
    // keep the short side modest: this box has one CPU
    const short = this.shortSide;
    if (aspectRatio === '9:16') return { width: short, height: Math.round((short * 16) / 9) };
    return { width: Math.round((short * 16) / 9), height: short };
  }

  /** Reference still if the project has one, otherwise a procedural still. */
  private async stillFor(
    request: VideoGenerationRequest,
    dir: string,
    width: number,
    height: number,
  ): Promise<string> {
    const ref = request.referenceImages.find((r) => r.localPath);
    if (ref?.localPath) return ref.localPath;

    const procedural = join(dir, 'procedural-still.png');
    const overlay = this.escapeDrawText(this.overlayText(request));
    await exec(this.ffmpegPath, [
      '-y',
      '-f', 'lavfi',
      '-i', `gradients=s=${width}x${height}:c0=0x101a3a:c1=0x8a4b1f:d=1:r=1`,
      '-frames:v', '1',
      '-vf',
      `drawtext=fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf:text='${overlay}':` +
        `fontcolor=white:fontsize=${Math.round(width / 22)}:line_spacing=14:` +
        `x=(w-text_w)/2:y=(h-text_h)/2:box=1:boxcolor=black@0.35:boxborderw=24`,
      procedural,
    ]);
    return procedural;
  }

  private overlayText(request: VideoGenerationRequest): string {
    const oneLine = request.prompt.replace(/\s+/g, ' ').trim();
    const words = oneLine.split(' ');
    const lines: string[] = [];
    let line = '';
    for (const word of words) {
      if ((line + ' ' + word).trim().length > 34) {
        lines.push(line.trim());
        line = word;
      } else {
        line = `${line} ${word}`;
      }
      if (lines.length === 4) break;
    }
    if (line && lines.length < 5) lines.push(line.trim());
    return `${lines.join('\n')}\n\nMOCK · ${request.aspectRatio} · ${request.durationSec}s`;
  }

  private escapeDrawText(text: string): string {
    return text
      .replace(/\\/g, '\\\\')
      .replace(/:/g, '\\:')
      .replace(/'/g, "\\'")
      .replace(/%/g, '\\%');
  }

  private async encode(args: {
    still: string;
    outPath: string;
    width: number;
    height: number;
    durationSec: DurationSec;
    request: VideoGenerationRequest;
  }) {
    const { still, outPath, width, height, durationSec } = args;
    const fps = 30;
    const frames = durationSec * fps;
    // slow zoom from 1.0 to ~1.12 over the clip
    const zoomStep = 0.12 / frames;

    // A small honest label on every frame: which provider made this, and the
    // format it was asked for. Makes a mock file obvious at a glance.
    const label = this.escapeDrawText(
      `MOCK PROVIDER - ${args.request.aspectRatio} - ${durationSec}s`,
    );
    const filter = [
      `scale=${width * 2}:${height * 2}:force_original_aspect_ratio=increase`,
      `crop=${width * 2}:${height * 2}`,
      `zoompan=z='min(zoom+${zoomStep.toFixed(6)},1.12)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${width}x${height}:fps=${fps}`,
      `drawtext=fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf:text='${label}':` +
        `fontcolor=white@0.9:fontsize=${Math.round(width / 26)}:x=24:y=h-th-28:` +
        `box=1:boxcolor=black@0.45:boxborderw=10`,
      'format=yuv420p',
    ].join(',');

    await exec(this.ffmpegPath, [
      '-y',
      '-loop', '1',
      '-framerate', String(fps),
      '-i', still,
      '-f', 'lavfi',
      '-i', 'anullsrc=r=44100:cl=stereo',
      '-vf', filter,
      '-t', String(durationSec),
      '-r', String(fps),
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '26',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '64k',
      '-shortest',
      '-movflags', '+faststart',
      outPath,
    ], { maxBuffer: 1024 * 1024 * 8 });
  }

  private async probe(path: string): Promise<{ duration: number; width: number; height: number }> {
    const { stdout } = await exec(this.ffprobePath, [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,duration:format=duration',
      '-of', 'json',
      path,
    ]);
    const parsed = JSON.parse(stdout) as {
      streams?: { width?: number; height?: number; duration?: string }[];
      format?: { duration?: string };
    };
    const stream = parsed.streams?.[0] ?? {};
    const duration = Number(parsed.format?.duration ?? stream.duration ?? 0);
    return {
      duration,
      width: Number(stream.width ?? 0),
      height: Number(stream.height ?? 0),
    };
  }
}
