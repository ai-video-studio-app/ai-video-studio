/**
 * Test-data helpers for local demo runs only. Never imported by the server.
 *
 *   npx tsx scripts/dev-tools.ts set-balance <email> <amount>
 *   npx tsx scripts/dev-tools.ts drop-video <sceneId>
 *   npx tsx scripts/dev-tools.ts balance <email>
 */
import { adminDb } from '../src/supabase.js';
import { config } from '../src/config.js';

async function userByEmail(email: string): Promise<string> {
  const { data, error } = await adminDb.auth.admin.listUsers({ page: 1, perPage: 200 });
  if (error) throw error;
  const user = data.users.find((u) => u.email?.toLowerCase() === email.toLowerCase());
  if (!user) throw new Error('no such user: ' + email);
  return user.id;
}

const [cmd, a, b] = process.argv.slice(2);

switch (cmd) {
  case 'set-balance': {
    const userId = await userByEmail(a);
    const { error } = await adminDb.from('credit_accounts').update({ credits_balance: Number(b) }).eq('user_id', userId);
    if (error) throw error;
    console.log('balance set to', b, 'for', a);
    break;
  }
  case 'balance': {
    const userId = await userByEmail(a);
    const { data } = await adminDb.from('credit_accounts').select('credits_balance').eq('user_id', userId).maybeSingle();
    console.log(data?.credits_balance);
    break;
  }
  case 'drop-video': {
    const { data: scene, error } = await adminDb.from('scenes').select('video_path').eq('id', a).maybeSingle();
    if (error) throw error;
    if (!scene?.video_path) throw new Error('scene has no video');
    const { error: rmError } = await adminDb.storage.from(config.STORAGE_BUCKET).remove([scene.video_path]);
    if (rmError) throw rmError;
    console.log('removed', scene.video_path);
    break;
  }
  default:
    console.error('unknown command', cmd);
    process.exit(1);
}
