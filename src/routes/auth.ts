import { Router } from 'express';
import { z } from 'zod';
import { ApiError } from '../errors.js';
import { adminDb, authDb } from '../supabase.js';
import { requireAuth } from '../middleware/auth.js';

export const authRouter = Router();

const credentials = z.object({
  email: z.string().email(),
  password: z.string().min(8, 'password must be at least 8 characters'),
});

/**
 * Signup. Supabase Auth owns identity; the on_auth_user_created trigger
 * creates the credit account and the signup bonus in the same transaction.
 */
authRouter.post('/signup', async (req, res, next) => {
  try {
    const body = credentials.parse(req.body);
    const { data: created, error: createError } = await adminDb.auth.admin.createUser({
      email: body.email,
      password: body.password,
      email_confirm: true,
    });
    if (createError) {
      throw ApiError.badRequest('SIGNUP_FAILED', createError.message);
    }

    const { data: session, error: signInError } = await authDb.auth.signInWithPassword({
      email: body.email,
      password: body.password,
    });
    if (signInError || !session.session) {
      throw new ApiError(500, 'SESSION_FAILED', signInError?.message ?? 'could not open a session');
    }

    const { data: account } = await adminDb
      .from('credit_accounts')
      .select('credits_balance')
      .eq('user_id', created.user!.id)
      .maybeSingle();

    res.status(201).json({
      user: { id: created.user!.id, email: created.user!.email },
      accessToken: session.session.access_token,
      refreshToken: session.session.refresh_token,
      expiresAt: session.session.expires_at,
      creditsBalance: account?.credits_balance ?? 0,
    });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/signin', async (req, res, next) => {
  try {
    const body = credentials.parse(req.body);
    const { data, error } = await authDb.auth.signInWithPassword(body);
    if (error || !data.session) throw ApiError.unauthorized('wrong email or password');
    res.json({
      user: { id: data.user!.id, email: data.user!.email },
      accessToken: data.session.access_token,
      refreshToken: data.session.refresh_token,
      expiresAt: data.session.expires_at,
    });
  } catch (err) {
    next(err);
  }
});

/** Who am I + current balance, read through the user's own RLS policies. */
authRouter.get('/me', requireAuth, async (req, res, next) => {
  try {
    const { data: account } = await req.db!
      .from('credit_accounts')
      .select('credits_balance')
      .eq('user_id', req.user!.id)
      .maybeSingle();
    res.json({
      user: { id: req.user!.id, email: req.user!.email, createdAt: req.user!.created_at },
      creditsBalance: account?.credits_balance ?? 0,
    });
  } catch (err) {
    next(err);
  }
});
