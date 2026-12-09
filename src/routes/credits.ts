import { Router } from 'express';
import { ApiError } from '../errors.js';
import { requireAuth } from '../middleware/auth.js';

export const creditsRouter = Router();
creditsRouter.use(requireAuth);

/** Balance + ledger, read through the user's own RLS policies. */
creditsRouter.get('/credits', async (req, res, next) => {
  try {
    const [{ data: account, error: accountError }, { data: transactions, error: txError }] = await Promise.all([
      req.db!.from('credit_accounts').select('credits_balance, updated_at').eq('user_id', req.user!.id).maybeSingle(),
      req
        .db!.from('credit_transactions')
        .select('id, kind, amount, balance_after, scene_id, job_id, reason, created_at')
        .order('created_at', { ascending: false })
        .limit(50),
    ]);
    if (accountError) throw ApiError.badRequest('BALANCE_FAILED', accountError.message);
    if (txError) throw ApiError.badRequest('LEDGER_FAILED', txError.message);
    res.json({
      creditsBalance: account?.credits_balance ?? 0,
      updatedAt: account?.updated_at ?? null,
      transactions: transactions ?? [],
    });
  } catch (err) {
    next(err);
  }
});
