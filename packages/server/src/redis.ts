import { Redis } from "ioredis";
import { env } from "./env";

let client: Redis | undefined;

/**
 * Every key this app writes starts with this, so the Solana build can share a Redis with the Base build
 * (or anything else) without either reading the other's caches, leases or quotes. ioredis adds it to keys,
 * but not to pub/sub channel names, so CHANNELS carries it by hand.
 */
export const REDIS_PREFIX = "dawn:";

export function redis(): Redis {
  if (!client) client = new Redis(env().REDIS_URL, { maxRetriesPerRequest: 3, lazyConnect: false, keyPrefix: REDIS_PREFIX });
  return client;
}

/** A separate connection, since a subscribed Redis client can't issue ordinary commands. */
export function newSubscriber(): Redis {
  return new Redis(env().REDIS_URL, { maxRetriesPerRequest: null });
}

export async function closeRedis() {
  await client?.quit();
  client = undefined;
}

const USER_CHANNEL = `${REDIS_PREFIX}chan:user:`;

export const CHANNELS = {
  ticks: `${REDIS_PREFIX}chan:ticks`,
  theses: `${REDIS_PREFIX}chan:theses`,
  stats: `${REDIS_PREFIX}chan:stats`,
  user: (userId: string) => `${USER_CHANNEL}${userId}`,
  userPattern: `${USER_CHANNEL}*`,
  /** The user id in a channel name from userPattern, or null if it isn't one. */
  userIdFrom: (channel: string) => (channel.startsWith(USER_CHANNEL) ? channel.slice(USER_CHANNEL.length) : null),
} as const;

export const KEYS = {
  price: (tokenKey: string) => `price:${tokenKey}`,
  snapshot: (tokenKey: string) => `snap:${tokenKey}`,
  snapshotStale: (tokenKey: string) => `snap:stale:${tokenKey}`,
  activeTokens: "active:tokens",
  market: (tab: string, chain: string) => `market:${tab}:${chain}`,
  boosts: "market:boosts",
  candles: (poolKey: string, tf: string) => `candles:${poolKey}:${tf}`,
  tape: (poolKey: string) => `tape:${poolKey}`,
  tokenInfo: (tokenKey: string) => `tokeninfo:${tokenKey}`,
  quote: (id: string) => `quote:${id}`,
  quoteUsed: (id: string) => `quote:${id}:used`,
  onlineWallets: "online:wallets",
  lastBalance: (address: string) => `balance:${address}`,
} as const;

export async function cachedJson<T>(key: string, ttlSeconds: number, load: () => Promise<T>): Promise<T> {
  const r = redis();
  const hit = await r.get(key);
  if (hit) return JSON.parse(hit) as T;
  const value = await load();
  await r.set(key, JSON.stringify(value), "EX", ttlSeconds);
  return value;
}

export async function publish(channel: string, message: unknown) {
  await redis().publish(channel, JSON.stringify(message));
}
