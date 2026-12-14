export class TimeoutError extends Error {
  readonly timeoutMs: number;
  readonly operation: string;

  constructor(operation: string, timeoutMs: number) {
    super(`Operation "${operation}" timed out after ${timeoutMs}ms`);
    this.name = "TimeoutError";
    this.timeoutMs = timeoutMs;
    this.operation = operation;
  }
}

export class RetryExhaustedError extends Error {
  readonly attempts: number;
  readonly lastError: unknown;

  constructor(operation: string, attempts: number, lastError: unknown) {
    const detail = lastError instanceof Error ? lastError.message : String(lastError);
    super(`Operation "${operation}" failed after ${attempts} attempts: ${detail}`);
    this.name = "RetryExhaustedError";
    this.attempts = attempts;
    this.lastError = lastError;
  }
}

export type JitterMode = "full" | "equal" | "none";

export interface BackoffDelayOptions {
  attempt: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterMode?: JitterMode | undefined;
  random?: (() => number) | undefined;
}

/**
 * Computes exponential backoff delay with optional full or equal jitter.
 */
export function computeJitteredBackoffDelayMs(options: BackoffDelayOptions): number {
  const attempt = Math.max(1, Math.floor(options.attempt));
  const baseDelayMs = Math.max(0, options.baseDelayMs);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs);
  const uncapped = baseDelayMs * 2 ** (attempt - 1);
  const capped = Math.min(maxDelayMs, Number.isFinite(uncapped) ? uncapped : maxDelayMs);

  const mode = options.jitterMode ?? "full";
  if (mode === "none") {
    return Math.round(capped);
  }
  const rng = options.random ?? Math.random;
  const roll = Math.min(1, Math.max(0, rng()));
  if (mode === "equal") {
    return Math.round(capped / 2 + roll * (capped / 2));
  }
  return Math.round(roll * capped);
}

export interface RetryAttemptInfo {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  error: unknown;
}

export interface RetryWithBackoffOptions {
  operation: string;
  maxAttempts?: number | undefined;
  baseDelayMs?: number | undefined;
  maxDelayMs?: number | undefined;
  jitterMode?: JitterMode | undefined;
  shouldRetry?: ((error: unknown, attempt: number) => boolean) | undefined;
  getDelayOverrideMs?: ((error: unknown, attempt: number) => number | undefined) | undefined;
  onRetry?: ((info: RetryAttemptInfo) => void) | undefined;
  abortSignal?: AbortSignal | undefined;
  sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  random?: (() => number) | undefined;
}

function toAbortError(reason: unknown, fallbackMessage = "Operation aborted"): Error {
  if (reason instanceof Error) {
    return reason;
  }
  if (typeof reason === "string" && reason.length > 0) {
    return new Error(reason);
  }
  return new Error(fallbackMessage);
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  if (signal?.aborted) {
    return Promise.reject(toAbortError(signal.reason));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    timer.unref?.();

    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(toAbortError(signal?.reason));
    };
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Executes an async operation with bounded exponential backoff retries and jitter.
 */
export async function retryWithBackoff<T>(
  fn: (attempt: number) => Promise<T>,
  options: RetryWithBackoffOptions,
): Promise<T> {
  const maxAttempts = Math.max(1, Math.min(20, Math.floor(options.maxAttempts ?? 3)));
  const baseDelayMs = options.baseDelayMs ?? 150;
  const maxDelayMs = options.maxDelayMs ?? 5000;
  const shouldRetry = options.shouldRetry ?? (() => true);
  const sleep = options.sleep ?? defaultSleep;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (options.abortSignal?.aborted) {
      throw options.abortSignal.reason ?? new Error(`Operation "${options.operation}" aborted`);
    }

    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      if (attempt >= maxAttempts || !shouldRetry(error, attempt)) {
        throw error;
      }

      const override = options.getDelayOverrideMs?.(error, attempt);
      const delayMs =
        override !== undefined && Number.isFinite(override) && override >= 0
          ? Math.min(maxDelayMs, Math.round(override))
          : computeJitteredBackoffDelayMs({
              attempt,
              baseDelayMs,
              maxDelayMs,
              jitterMode: options.jitterMode,
              random: options.random,
            });

      options.onRetry?.({
        attempt,
        maxAttempts,
        delayMs,
        error,
      });

      await sleep(delayMs, options.abortSignal);
    }
  }

  throw lastError;
}

/**
 * Runs an async operation under a bounded AbortSignal timeout.
 */
export async function withTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  operation: string,
  parentSignal?: AbortSignal,
): Promise<T> {
  if (parentSignal?.aborted) {
    throw parentSignal.reason ?? new Error(`Operation "${operation}" aborted`);
  }

  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const err = new TimeoutError(operation, timeoutMs);
      controller.abort(err);
      reject(err);
    }, timeoutMs);
    timer.unref?.();
  });

  try {
    return await Promise.race([fn(controller.signal), timeoutPromise]);
  } catch (err) {
    if (timedOut) {
      throw new TimeoutError(operation, timeoutMs);
    }
    throw err;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    parentSignal?.removeEventListener("abort", onParentAbort);
  }
}
