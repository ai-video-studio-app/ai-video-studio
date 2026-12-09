import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { config } from './config.js';

/** Full-power client. Server only: it bypasses RLS. Never returned to a client. */
export const adminDb = createClient(config.SUPABASE_URL, config.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

/** Anon client used only to verify passwords and mint sessions for the API. */
export const authDb = createClient(config.SUPABASE_URL, config.SUPABASE_ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

/**
 * Per-request client that carries the caller's access token, so every query
 * runs under that user's RLS policies. This is the client all user-facing
 * data access goes through.
 */
export function userDb(accessToken: string): SupabaseClient {
  return createClient(config.SUPABASE_URL, config.SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
  });
}
