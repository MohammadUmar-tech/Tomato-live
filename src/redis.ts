import { Redis } from 'ioredis';
import { config } from './config.js';

export const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 3 });
redis.on('error', (err: Error) => console.error('redis error', err.message));

/** A subscriber connection cannot run normal commands, so it is separate. */
export const subscriber = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
subscriber.on('error', (err: Error) => console.error('redis subscriber error', err.message));
