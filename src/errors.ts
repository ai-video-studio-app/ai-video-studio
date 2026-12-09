export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }

  static badRequest(code: string, message: string, details?: unknown) {
    return new ApiError(400, code, message, details);
  }
  static unauthorized(message = 'missing or invalid bearer token') {
    return new ApiError(401, 'UNAUTHORIZED', message);
  }
  static forbidden(message = 'not allowed') {
    return new ApiError(403, 'FORBIDDEN', message);
  }
  static notFound(message = 'not found') {
    return new ApiError(404, 'NOT_FOUND', message);
  }
  static conflict(code: string, message: string) {
    return new ApiError(409, code, message);
  }
  static paymentRequired(code: string, message: string) {
    return new ApiError(402, code, message);
  }
}

/** Maps a Postgres error raised by our SQL functions onto an API error. */
export function mapDbError(error: { message?: string; details?: string; code?: string } | null): ApiError {
  const message = error?.message ?? 'database error';
  if (message.includes('INSUFFICIENT_CREDITS')) {
    return ApiError.paymentRequired('INSUFFICIENT_CREDITS', 'not enough credits for this generation');
  }
  if (message.includes('SCENE_BUSY')) {
    return ApiError.conflict('SCENE_BUSY', 'this scene already has a generation in progress');
  }
  if (message.includes('SCENE_NOT_FOUND')) {
    return ApiError.notFound('scene not found');
  }
  if (message.includes('FORBIDDEN')) {
    return ApiError.forbidden();
  }
  if (message.includes('MISSING_IDEMPOTENCY_KEY') || message.includes('INVALID_AMOUNT')) {
    return ApiError.badRequest('INVALID_REQUEST', message);
  }
  return new ApiError(500, 'DB_ERROR', message, error?.details);
}
