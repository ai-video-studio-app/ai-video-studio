import 'dotenv/config';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createApp } from '../src/app.js';
import { adminDb } from '../src/supabase.js';

const exec = promisify(execFile);

export interface ApiResponse<T = any> {
  status: number;
  body: T;
}

export class TestServer {
  private server?: Server;
  baseUrl = '';

  async start() {
    const app = createApp();
    await new Promise<void>((resolve) => {
      this.server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const { port } = this.server!.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${port}`;
    return this;
  }

  async stop() {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
  }
}

export async function api<T = any>(
  baseUrl: string,
  path: string,
  options: { method?: string; token?: string; body?: unknown; form?: FormData } = {},
): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let body: BodyInit | undefined;
  if (options.form) {
    body = options.form;
  } else if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body,
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    /* keep raw text */
  }
  return { status: res.status, body: parsed as T };
}

export interface TestUser {
  id: string;
  email: string;
  password: string;
  token: string;
}

let userCounter = 0;

export async function createUser(baseUrl: string, label: string): Promise<TestUser> {
  userCounter += 1;
  const email = `phase1-${label}-${Date.now()}-${userCounter}@example.com`;
  const password = `Test-password-${userCounter}-${Math.random().toString(36).slice(2, 10)}`;
  const res = await api(baseUrl, '/api/auth/signup', { method: 'POST', body: { email, password } });
  if (res.status !== 201) {
    throw new Error(`signup failed (${res.status}): ${JSON.stringify(res.body)}`);
  }
  return { id: res.body.user.id, email, password, token: res.body.accessToken };
}

/** Sets an exact balance through the service role, for concurrency tests. */
export async function setBalance(userId: string, balance: number) {
  const { error } = await adminDb.from('credit_accounts').upsert(
    { user_id: userId, credits_balance: balance, updated_at: new Date().toISOString() },
    { onConflict: 'user_id' },
  );
  if (error) throw new Error(`setBalance failed: ${error.message}`);
}

export async function balanceOf(userId: string): Promise<number> {
  const { data, error } = await adminDb
    .from('credit_accounts')
    .select('credits_balance')
    .eq('user_id', userId)
    .single();
  if (error) throw new Error(`balanceOf failed: ${error.message}`);
  return data.credits_balance;
}

export async function ledgerOf(userId: string) {
  const { data, error } = await adminDb
    .from('credit_transactions')
    .select('id, kind, amount, balance_after, idempotency_key, refunds_transaction_id, job_id, created_at')
    .eq('user_id', userId)
    .order('created_at', { ascending: true });
  if (error) throw new Error(`ledgerOf failed: ${error.message}`);
  return data ?? [];
}

export async function makeReferenceImage(path: string): Promise<void> {
  await exec(process.env.FFMPEG_PATH ?? 'ffmpeg', [
    '-y',
    '-f', 'lavfi',
    '-i', 'gradients=s=720x1280:c0=0x2b1a12:c1=0xc9a227:d=1:r=1',
    '-frames:v', '1',
    '-vf',
    "drawtext=fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf:text='LAYLA\nhero reference\nfront view':fontcolor=white:fontsize=48:line_spacing=12:x=(w-text_w)/2:y=(h-text_h)/2",
    path,
  ]);
}

export async function waitForJob(baseUrl: string, token: string, jobId: string, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  let last: any = null;
  while (Date.now() < deadline) {
    const res = await api(baseUrl, `/api/jobs/${jobId}`, { token });
    last = res.body;
    if (res.body?.status === 'succeeded' || res.body?.status === 'failed') return res.body;
    await new Promise((r) => setTimeout(r, 700));
  }
  throw new Error(`job ${jobId} did not settle: ${JSON.stringify(last)}`);
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
}

export function pass(message: string) {
  console.log(`  PASS  ${message}`);
}

export function step(message: string) {
  console.log(`\n== ${message}`);
}

export function summarise(label: string, value: unknown) {
  console.log(`  ${label}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
}
