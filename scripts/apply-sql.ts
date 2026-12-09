/**
 * Applies sql/*.sql to the Supabase project over the Management API.
 * Requires SUPABASE_ACCESS_TOKEN (personal access token) and SUPABASE_PROJECT_REF.
 * Alternatively paste the files into the dashboard SQL editor.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const token = process.env.SUPABASE_ACCESS_TOKEN;
const ref = process.env.SUPABASE_PROJECT_REF;
if (!token || !ref) {
  console.error('SUPABASE_ACCESS_TOKEN and SUPABASE_PROJECT_REF are required');
  process.exit(1);
}

const dir = join(process.cwd(), 'sql');
const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();

for (const file of files) {
  const sql = readFileSync(join(dir, file), 'utf8');
  const res = await fetch(`https://api.supabase.com/v1/projects/${ref}/database/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: sql }),
  });
  const text = await res.text();
  console.log(`${file}: HTTP ${res.status} ${text.slice(0, 400)}`);
  if (!res.ok) process.exit(1);
}
