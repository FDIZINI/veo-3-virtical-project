import { ConnectionOptions } from 'bullmq';
import { config } from '@/config';

/**
 * Parse the configured Redis URL into a BullMQ ConnectionOptions object.
 * Centralises the URL-parsing logic that was previously duplicated across
 * every queue and worker constructor.
 */
export function getRedisConnection(): ConnectionOptions {
  const rawUrl = config.redis.url;

  if (rawUrl.includes('://')) {
    const parsed = new URL(rawUrl);
    return {
      host: parsed.hostname,
      port: parsed.port ? parseInt(parsed.port, 10) : 6379,
      password: config.redis.password,
    };
  }

  return {
    host: rawUrl,
    port: 6379,
    password: config.redis.password,
  };
}
