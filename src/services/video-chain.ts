import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * Merging a chain of shots into one file.
 *
 * Shots can come from the same provider and still differ slightly (bitrate,
 * pixel format, audio presence), so the concat demuxer with stream copy is not
 * safe. This re-encodes through a filter graph that first normalises every
 * input to the same size, frame rate, sample aspect ratio and audio layout,
 * then concatenates. Slower than a copy, but it cannot produce the classic
 * "audio and video drift apart after the third clip" failure.
 */
export interface ChainMergeOptions {
  ffmpegPath?: string;
  ffprobePath?: string;
  width: number;
  height: number;
  fps?: number;
  /** Silent stereo track is added when the inputs carry no audio. */
  addSilentAudio?: boolean;
}

export interface ChainMergeResult {
  outPath: string;
  durationSec: number;
  width: number;
  height: number;
  bytes: number;
}

export async function probeVideo(
  filePath: string,
  ffprobePath = 'ffprobe',
): Promise<{ durationSec: number; width: number; height: number; hasAudio: boolean }> {
  const { stdout } = await run(ffprobePath, [
    '-v',
    'error',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    filePath,
  ]);
  const info = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
  };
  const video = info.streams?.find((s) => s.codec_type === 'video');
  return {
    durationSec: Number(info.format?.duration ?? 0),
    width: video?.width ?? 0,
    height: video?.height ?? 0,
    hasAudio: Boolean(info.streams?.some((s) => s.codec_type === 'audio')),
  };
}

export async function mergeShots(
  shotPaths: string[],
  outPath: string,
  options: ChainMergeOptions,
): Promise<ChainMergeResult> {
  if (shotPaths.length === 0) throw new Error('mergeShots needs at least one shot');
  const ffmpeg = options.ffmpegPath ?? 'ffmpeg';
  const ffprobe = options.ffprobePath ?? 'ffprobe';
  const fps = options.fps ?? 24;
  const { width, height } = options;

  const probes = await Promise.all(shotPaths.map((p) => probeVideo(p, ffprobe)));
  const withAudio = probes.every((p) => p.hasAudio);
  const useSilentAudio = !withAudio && (options.addSilentAudio ?? true);

  const args: string[] = ['-y'];
  for (const path of shotPaths) args.push('-i', path);
  if (useSilentAudio) {
    args.push('-f', 'lavfi', '-i', `anullsrc=channel_layout=stereo:sample_rate=48000`);
  }

  const filters: string[] = [];
  shotPaths.forEach((_, index) => {
    filters.push(
      `[${index}:v]scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
        `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps},format=yuv420p[v${index}]`,
    );
  });
  if (withAudio) {
    shotPaths.forEach((_, index) => {
      filters.push(`[${index}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a${index}]`);
    });
  } else if (useSilentAudio) {
    filters.push(`[${shotPaths.length}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[asilent]`);
  }

  const pairs: string[] = [];
  shotPaths.forEach((_, index) => {
    pairs.push(`[v${index}]` + (withAudio ? `[a${index}]` : useSilentAudio ? `[asilent]` : ''));
  });
  const concatInputs = pairs.join('');
  if (withAudio || useSilentAudio) {
    filters.push(`${concatInputs}concat=n=${shotPaths.length}:v=1:a=1[vout][aout]`);
  } else {
    filters.push(`${concatInputs}concat=n=${shotPaths.length}:v=1:a=0[vout]`);
  }

  args.push('-filter_complex', filters.join(';'), '-map', '[vout]');
  if (withAudio || useSilentAudio) args.push('-map', '[aout]', '-c:a', 'aac', '-b:a', '128k');
  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-movflags', '+faststart', outPath);

  await run(ffmpeg, args, { maxBuffer: 1024 * 1024 * 16 });

  const info = await probeVideo(outPath, ffprobe);
  const { stat } = await import('node:fs/promises');
  const fileStat = await stat(outPath);
  return {
    outPath,
    durationSec: info.durationSec,
    width: info.width,
    height: info.height,
    bytes: fileStat.size,
  };
}

/**
 * The shot plan for a long video: 6 x 5s or 3 x 10s, both landing on 30s.
 * Kept here so the API, the worker and the tests agree on one definition.
 */
export const LONG_VIDEO_SECONDS = 30;

export function planShots(totalSeconds: number, maxShotSeconds: 5 | 10 = 5): number[] {
  if (totalSeconds !== LONG_VIDEO_SECONDS) {
    throw new Error(`only ${LONG_VIDEO_SECONDS}s chains are supported, got ${totalSeconds}s`);
  }
  const shot = maxShotSeconds === 10 && totalSeconds % 10 === 0 ? 10 : 5;
  const count = totalSeconds / shot;
  return Array.from({ length: count }, () => shot);
}
