import type { SupabaseClient } from '@supabase/supabase-js';
import { config } from '../config.js';
import { ApiError, mapDbError } from '../errors.js';
import { adminDb } from '../supabase.js';

export interface StartGenerationResult {
  jobId: string;
  deductTransactionId: string;
  balanceAfter: number | null;
  replayed: boolean;
}

export interface CreditMovement {
  transactionId: string;
  balanceAfter: number;
  replayed: boolean;
}

/**
 * Credit operations. Every money movement is a single Postgres function call,
 * so the balance and the ledger can never disagree, and every call carries an
 * idempotency key so a retry cannot charge or restore twice.
 */
export class CreditService {
  constructor(private readonly db: SupabaseClient = adminDb) {}

  /** Creates the job and charges the credit in one transaction. */
  async startGeneration(params: {
    sceneId: string;
    costCredits?: number;
    provider: string;
    idempotencyKey: string;
    db?: SupabaseClient;
  }): Promise<StartGenerationResult> {
    const db = params.db ?? this.db;
    const { data, error } = await db.rpc('start_generation', {
      p_scene_id: params.sceneId,
      p_cost_credits: params.costCredits ?? config.SCENE_COST_CREDITS,
      p_provider: params.provider,
      p_idempotency_key: params.idempotencyKey,
    });
    if (error) throw mapDbError(error);
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) throw new ApiError(500, 'DB_ERROR', 'start_generation returned no row');
    return {
      jobId: row.job_id,
      deductTransactionId: row.deduct_transaction_id,
      balanceAfter: row.balance_after === null ? null : Number(row.balance_after),
      replayed: Boolean(row.replayed),
    };
  }

  /**
   * Restores a charge exactly once. Safe to call from the worker, from a
   * retry, and from the startup sweeper at the same time.
   */
  async refund(deductTransactionId: string, reason: string): Promise<CreditMovement> {
    const { data, error } = await this.db.rpc('refund_credits', {
      p_deduct_transaction_id: deductTransactionId,
      p_reason: reason,
    });
    if (error) throw mapDbError(error);
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) throw new ApiError(500, 'DB_ERROR', 'refund_credits returned no row');
    return {
      transactionId: row.transaction_id,
      balanceAfter: Number(row.balance_after),
      replayed: Boolean(row.replayed),
    };
  }

  async deduct(params: {
    userId: string;
    amount: number;
    idempotencyKey: string;
    sceneId?: string | null;
    jobId?: string | null;
    reason?: string;
  }): Promise<CreditMovement> {
    const { data, error } = await this.db.rpc('deduct_credits', {
      p_user_id: params.userId,
      p_amount: params.amount,
      p_idempotency_key: params.idempotencyKey,
      p_scene_id: params.sceneId ?? null,
      p_job_id: params.jobId ?? null,
      p_reason: params.reason ?? null,
    });
    if (error) throw mapDbError(error);
    const row = Array.isArray(data) ? data[0] : data;
    return {
      transactionId: row.transaction_id,
      balanceAfter: Number(row.balance_after),
      replayed: Boolean(row.replayed),
    };
  }

  async grant(params: { userId: string; amount: number; reason: string; idempotencyKey?: string }) {
    const { data, error } = await this.db.rpc('grant_credits', {
      p_user_id: params.userId,
      p_amount: params.amount,
      p_reason: params.reason,
      p_idempotency_key: params.idempotencyKey ?? null,
    });
    if (error) throw mapDbError(error);
    const row = Array.isArray(data) ? data[0] : data;
    return {
      transactionId: row.transaction_id,
      balanceAfter: Number(row.balance_after),
      replayed: Boolean(row.replayed),
    };
  }

  async balance(userId: string): Promise<number> {
    const { data, error } = await this.db
      .from('credit_accounts')
      .select('credits_balance')
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw mapDbError(error);
    return data?.credits_balance ?? 0;
  }
}

export const credits = new CreditService();
