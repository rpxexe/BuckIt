export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtMs: number;
  retryAfterSeconds: number;
}

export interface RateLimiter {
  consume(key: string, cost?: number, nowMs?: number): Promise<RateLimitDecision>;
}

export interface SlidingWindowRateLimiterOptions {
  windowMs: number;
  maxRequests: number;
  maxTrackedKeys?: number | undefined;
}

interface CounterBucket {
  windowStartMs: number;
  previousCount: number;
  currentCount: number;
}

/**
 * Approximate sliding-window rate limiter using weighted previous + current window counters.
 * Bounded in memory via LRU-style eviction on tracked keys.
 */
export class SlidingWindowRateLimiter implements RateLimiter {
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly maxTrackedKeys: number;
  private readonly buckets = new Map<string, CounterBucket>();

  constructor(options: SlidingWindowRateLimiterOptions) {
    this.windowMs = Math.max(100, options.windowMs);
    this.maxRequests = Math.max(1, options.maxRequests);
    this.maxTrackedKeys = Math.max(100, options.maxTrackedKeys ?? 10_000);
  }

  consume(key: string, cost = 1, nowMs = Date.now()): Promise<RateLimitDecision> {
    const safeCost = Math.max(1, Math.floor(cost));
    const currentWindowStart = Math.floor(nowMs / this.windowMs) * this.windowMs;
    const elapsedInWindow = nowMs - currentWindowStart;
    const prevWeight = Math.max(0, (this.windowMs - elapsedInWindow) / this.windowMs);

    let entry = this.buckets.get(key);
    if (!entry) {
      if (this.buckets.size >= this.maxTrackedKeys) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) {
          this.buckets.delete(oldestKey);
        }
      }
      entry = { windowStartMs: currentWindowStart, previousCount: 0, currentCount: 0 };
    } else if (entry.windowStartMs === currentWindowStart) {
      // keep counts as is
    } else if (entry.windowStartMs === currentWindowStart - this.windowMs) {
      entry = {
        windowStartMs: currentWindowStart,
        previousCount: entry.currentCount,
        currentCount: 0,
      };
    } else {
      entry = {
        windowStartMs: currentWindowStart,
        previousCount: 0,
        currentCount: 0,
      };
    }

    // Refresh insertion order for eviction
    this.buckets.delete(key);
    this.buckets.set(key, entry);

    const estimatedCount = entry.previousCount * prevWeight + entry.currentCount;
    const resetAtMs = currentWindowStart + this.windowMs;
    const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));

    if (estimatedCount + safeCost > this.maxRequests) {
      return Promise.resolve({
        allowed: false,
        limit: this.maxRequests,
        remaining: 0,
        resetAtMs,
        retryAfterSeconds,
      });
    }

    entry.currentCount += safeCost;
    const remaining = Math.max(0, Math.floor(this.maxRequests - (entry.previousCount * prevWeight + entry.currentCount)));

    return Promise.resolve({
      allowed: true,
      limit: this.maxRequests,
      remaining,
      resetAtMs,
      retryAfterSeconds,
    });
  }

  clear(): void {
    this.buckets.clear();
  }
}

export interface RedisRateLimitClient {
  incr(key: string): Promise<number>;
  pexpire(key: string, milliseconds: number): Promise<number>;
  pttl(key: string): Promise<number>;
}

/**
 * Fixed-window Redis-backed rate limiter with safe local fallback when Redis errors.
 */
export class RedisRateLimiter implements RateLimiter {
  private readonly redis: RedisRateLimitClient;
  private readonly fallback: SlidingWindowRateLimiter;
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly keyPrefix: string;

  constructor(options: {
    redis: RedisRateLimitClient;
    windowMs: number;
    maxRequests: number;
    keyPrefix?: string | undefined;
  }) {
    this.redis = options.redis;
    this.windowMs = Math.max(100, options.windowMs);
    this.maxRequests = Math.max(1, options.maxRequests);
    this.keyPrefix = options.keyPrefix ?? "buckit:rl";
    this.fallback = new SlidingWindowRateLimiter({
      windowMs: this.windowMs,
      maxRequests: this.maxRequests,
    });
  }

  async consume(key: string, cost = 1, nowMs = Date.now()): Promise<RateLimitDecision> {
    const windowBucket = Math.floor(nowMs / this.windowMs);
    const redisKey = `${this.keyPrefix}:${key}:${windowBucket}`;
    try {
      const count = await this.redis.incr(redisKey);
      if (count <= Math.max(1, cost)) {
        await this.redis.pexpire(redisKey, this.windowMs);
      }
      const pttl = await this.redis.pttl(redisKey);
      const resetInMs = pttl > 0 ? pttl : this.windowMs;
      const resetAtMs = nowMs + resetInMs;
      const allowed = count <= this.maxRequests;
      return {
        allowed,
        limit: this.maxRequests,
        remaining: Math.max(0, this.maxRequests - count),
        resetAtMs,
        retryAfterSeconds: Math.max(1, Math.ceil(resetInMs / 1000)),
      };
    } catch {
      return this.fallback.consume(key, cost, nowMs);
    }
  }
}
