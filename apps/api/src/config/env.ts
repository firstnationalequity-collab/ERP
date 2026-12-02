import { z } from 'zod';

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().url().default('postgres://albert:albert@localhost:5432/albert_erp'),
  DATABASE_URL_TEST: z.string().url().default('postgres://albert:albert@localhost:5432/albert_erp_test'),
  JWT_ACCESS_SECRET: z.string().min(32).default('dev-only-access-secret-change-me-0000000'),
  JWT_REFRESH_SECRET: z.string().min(32).default('dev-only-refresh-secret-change-me-000000'),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  COMPANY_TIMEZONE: z.string().default('Asia/Karachi'),
  /** Password for the first admin created by the seed. Required in production (seed refuses without it). */
  INITIAL_ADMIN_PASSWORD: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(10).optional()),
  /** Development only: password of the demo users created by `pnpm db:seed:dev` (refused outside development). */
  DEV_DEMO_PASSWORD: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(10).optional()),
  /** Root folder for the local-disk attachment storage driver. */
  STORAGE_DIR: z.string().min(1).default('./storage'),
  FBR_MODE: z.enum(['off', 'sandbox', 'production']).optional(),
  FBR_BASE_URL: z.preprocess((v) => v === '' ? undefined : v, z.string().url().optional()),
  FBR_TOKEN: z.preprocess((v) => v === '' ? undefined : v, z.string().trim().min(1).optional()),
  FBR_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(10_000),
  FBR_SANDBOX_SCENARIO_ID: z.string().trim().optional(),
  FBR_SELLER_PROVINCE: z.string().trim().optional(),
  FBR_SALE_TYPE: z.string().trim().optional(),
  FBR_TOLL_SALE_TYPE: z.string().trim().optional(),
  FBR_CREDIT_NOTE_TYPE: z.enum(['', 'Debit Note', 'Credit Note']).optional(),
});

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = {
  ...parsed.data,
  FBR_MODE: parsed.data.FBR_MODE ?? (parsed.data.NODE_ENV === 'production' ? 'off' : 'sandbox'),
} as const;

if (env.FBR_MODE !== 'off') {
  const credentialsRequired = env.NODE_ENV === 'production' || env.FBR_MODE === 'production' ||
    Boolean(env.FBR_BASE_URL || env.FBR_TOKEN);
  if (credentialsRequired && (!env.FBR_BASE_URL || !env.FBR_TOKEN)) {
    throw new Error('FBR_BASE_URL and FBR_TOKEN are required for the PRAL connector');
  }
  if (env.FBR_BASE_URL) {
    const endpoint = new URL(env.FBR_BASE_URL);
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      throw new Error('FBR_BASE_URL must be an HTTPS submission endpoint without credentials, query, or fragment');
    }
  }
}

if (env.NODE_ENV === 'production' && env.JWT_ACCESS_SECRET.startsWith('dev-only')) {
  throw new Error('Set real JWT secrets in production');
}

export const databaseUrl = env.NODE_ENV === 'test' ? env.DATABASE_URL_TEST : env.DATABASE_URL;
