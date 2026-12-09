import type { NextFunction, Request, Response } from 'express';
import type { SupabaseClient, User } from '@supabase/supabase-js';
import { ApiError } from '../errors.js';
import { adminDb, userDb } from '../supabase.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: User;
      db?: SupabaseClient;
      accessToken?: string;
    }
  }
}

export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  try {
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) throw ApiError.unauthorized();

    const { data, error } = await adminDb.auth.getUser(token);
    if (error || !data.user) throw ApiError.unauthorized('token rejected by Supabase auth');

    req.user = data.user;
    req.accessToken = token;
    req.db = userDb(token);
    next();
  } catch (err) {
    next(err);
  }
}
