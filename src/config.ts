const int = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && process.env[name] !== '' ? v : fallback;
};
const bool = (name: string, fallback: boolean) =>
  process.env[name] === undefined ? fallback : ['1', 'true', 'yes'].includes(process.env[name]!.toLowerCase());

export const config = {
  port: int('PORT', 3000),
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5432/tomato',
  dbSsl: bool('DATABASE_SSL', false),
  dbPool: int('DATABASE_POOL', 20),
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
  jwtSecret: process.env.JWT_SECRET ?? 'dev-only-secret-change-me',
  webhookSecret: process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
  webhookToleranceSec: int('WEBHOOK_TOLERANCE_SECONDS', 300),
  evalEndpoints: bool('EVAL_ENDPOINTS', false),
  adminEmail: process.env.ADMIN_EMAIL,
  adminPassword: process.env.ADMIN_PASSWORD,

  runWorker: bool('RUN_WORKER', true),
  workerConcurrency: int('WORKER_CONCURRENCY', 6),
  offerTtlSec: int('OFFER_TTL_SECONDS', 30),
  riderSilenceSec: int('RIDER_SILENCE_SECONDS', 60),
  dispatchRadiusM: int('DISPATCH_RADIUS_METERS', 5000),
  surgeRadiusM: int('SURGE_RADIUS_METERS', 8000),
  batching: bool('BATCHING_ENABLED', true),
  prepMinutes: int('PREP_MINUTES', 15),

  rateLimit: bool('RATE_LIMIT_ENABLED', true),

  llmApiKey: process.env.LLM_API_KEY ?? '',
  llmBaseUrl: (process.env.LLM_BASE_URL ?? 'https://api.groq.com/openai/v1').replace(/\/$/, ''),
  llmModel: process.env.LLM_MODEL ?? 'openai/gpt-oss-120b',
  llmTimeoutMs: int('LLM_TIMEOUT_MS', 8000),
};

if (process.env.NODE_ENV === 'production' && config.jwtSecret === 'dev-only-secret-change-me') {
  throw new Error('JWT_SECRET must be set in production');
}
