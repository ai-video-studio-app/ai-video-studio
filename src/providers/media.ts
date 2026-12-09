import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';
import { config } from '../config.js';

const exec = promisify(execFile);

/** Raised when a provider cannot run because its key or model is missing. */
export class ProviderConfigError extends Error {
  readonly code = 'PROVIDER_NOT_CONFIGURED';
  constructor(provider: string, missing: string[]) {
    super(`${provider} is not configured: set ${missing.join(', ')}`);
  }
}

/** Raised when the engine answered but the generation itself failed. */
export class ProviderFailure extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export interface ProbedVideo {
  duration: number;
  width: number;
  height: number;
  bytes: number;
}

/** Reads back what the engine actually produced, so nothing is taken on trust. */
export async function probeVideo(path: string, ffprobePath = config.FFPROBE_PATH): Promise<ProbedVideo> {
  const { stdout } = await exec(ffprobePath, [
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
  const info = await stat(path);
  return {
    duration: Number(parsed.format?.duration ?? stream.duration ?? 0),
    width: Number(stream.width ?? 0),
    height: Number(stream.height ?? 0),
    bytes: info.size,
  };
}

/** Downloads a finished render to a private temp file and returns its path. */
export async function downloadVideo(
  url: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = config.PROVIDER_TIMEOUT_MS,
): Promise<{ path: string; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'engine-video-'));
  await mkdir(dir, { recursive: true });
  const path = join(dir, `scene${extname(new URL(url).pathname) || '.mp4'}`);
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    throw new ProviderFailure('DOWNLOAD_FAILED', `could not download the render (http ${res.status})`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.byteLength < 1000) {
    throw new ProviderFailure('EMPTY_OUTPUT', 'the engine returned a file that is too small');
  }
  await writeFile(path, bytes);
  return { path, dir };
}

/** A reference still as a data URI, for engines that take image URLs. */
export async function dataUri(localPath: string, mimeType: string): Promise<string> {
  const bytes = await readFile(localPath);
  return `data:${mimeType};base64,${bytes.toString('base64')}`;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface JsonResult {
  status: number;
  body: any;
}

/** JSON request with a timeout and the engine's error text preserved. */
export async function jsonFetch(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<JsonResult> {
  const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text.slice(0, 500) };
  }
  return { status: res.status, body };
}

export function describeError(body: any): string {
  if (!body) return 'no body';
  if (typeof body.detail === 'string') return body.detail;
  if (typeof body.error === 'string') return body.error;
  if (body.error && typeof body.error.message === 'string') return body.error.message;
  return JSON.stringify(body).slice(0, 300);
}
