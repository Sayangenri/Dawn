import { env } from "./env";
import { RateLimiter } from "./http";

/**
 * One limiter for every call made with the app's Jupiter key: swaps, prices and lending all draw on the same
 * allowance. Jupiter's free tier allows about 5 requests per 10 seconds for the whole key, shared by the API and
 * the workers, so each process takes a little less than that and a 429 waits for the window to reset (see
 * fetchJson). After upgrading the Jupiter plan, raise JUPITER_REQUESTS_PER_MINUTE to match.
 */
let limiter: RateLimiter | undefined;
export function jupiterLimiter(): RateLimiter {
  if (!limiter) {
    const perMinute = env().JUPITER_API_KEY ? env().JUPITER_REQUESTS_PER_MINUTE : 55;
    limiter = new RateLimiter(perMinute, Math.max(1, Math.min(perMinute / 6, 20)));
  }
  return limiter;
}

/** The key's header, or none on the keyless hosts. */
export function jupiterHeaders(): Record<string, string> {
  const key = env().JUPITER_API_KEY;
  return key ? { "x-api-key": key } : {};
}
