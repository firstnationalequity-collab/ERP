// Configuration from environment variables only (CLAUDE.md: never commit secrets).
// parseEnv() is pure so the production refusals are tested (config/__tests__/env.test.ts); the module-level
// `env` stops the process on any refusal, before the API, a seed or a job touches the database.
import { z } from 'zod';

const blankToUndefined = (v: unknown) => (v === '' ? undefined : v);
const optionalString = z.preprocess(blankToUndefined, z.string().trim().min(1).optional());
const positiveInt = (fallback: number) => z.coerce.number().int().positive().default(fallback);

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.preprocess(blankToUndefined, z.string().url().optional()),
  DATABASE_URL_TEST: z.string().url().default('postgres://albert:albert@localhost:5432/albert_erp_test'),
  JWT_ACCESS_SECRET: z.preprocess(blankToUndefined, z.string().min(32).optional()),
  JWT_REFRESH_SECRET: z.preprocess(blankToUndefined, z.string().min(32).optional()),
  /** Allowed browser origins, comma separated (exact match). The SPA served from the same origin needs none. */
  CORS_ORIGIN: z.preprocess(blankToUndefined, z.string().optional()),
  /**
   * Reverse proxies in front of the API (nginx = 1). Express then takes the client IP from X-Forwarded-For,
   * which the rate limits and auth events need. 0 = the API is reached directly.
   */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  /** JSON / form body limit. Attachments have their own limit (core/attachments). */
  BODY_LIMIT: z.string().regex(/^\d+(kb|mb)$/).default('1mb'),
  COMPANY_TIMEZONE: z.string().default('Asia/Karachi'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).optional(),
  /** Password for the first admin (seed in development, `bootstrap:admin` in production). Never stored in a file. */
  INITIAL_ADMIN_PASSWORD: z.preprocess(blankToUndefined, z.string().min(10).optional()),
  /** Development only: password of the demo users created by `pnpm db:seed:dev` (refused outside development). */
  DEV_DEMO_PASSWORD: z.preprocess(blankToUndefined, z.string().min(10).optional()),
  /** Root folder for the local-disk attachment storage driver. */
  STORAGE_DIR: z.string().min(1).default('./storage'),
  // Rate limits (decisions.md, M10 item 2). Windows: login / e-signature 15 minutes, general API 1 minute.
  RATE_LOGIN_PER_IP: positiveInt(100),
  RATE_LOGIN_PER_USERNAME: positiveInt(10),
  RATE_ESIGN_PER_IP: positiveInt(300),
  RATE_ESIGN_PER_USERNAME: positiveInt(60),
  RATE_API_PER_IP: positiveInt(3000),
  FBR_MODE: z.enum(['off', 'sandbox', 'production']).optional(),
  FBR_BASE_URL: z.preprocess(blankToUndefined, z.string().url().optional()),
  FBR_TOKEN: optionalString,
  FBR_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(10_000),
  FBR_SANDBOX_SCENARIO_ID: z.string().trim().optional(),
  FBR_SELLER_PROVINCE: z.string().trim().optional(),
  FBR_SALE_TYPE: z.string().trim().optional(),
  FBR_TOLL_SALE_TYPE: z.string().trim().optional(),
  FBR_CREDIT_NOTE_TYPE: z.enum(['', 'Debit Note', 'Credit Note']).optional(),
});

const DEV_ACCESS_SECRET = 'dev-only-access-secret-change-me-0000000';
const DEV_REFRESH_SECRET = 'dev-only-refresh-secret-change-me-000000';
const DEV_DATABASE_URL = 'postgres://albert:albert@localhost:5432/albert_erp';
const DEV_CORS_ORIGIN = 'http://localhost:5173';

/** Placeholder / sample values that must never protect production. */
const WEAK_SECRET = /^(dev-only|change-me|ci-only|secret|test)/i;
const WEAK_DB_PASSWORDS = new Set(['', 'albert', 'postgres', 'password', 'admin', 'changeme', 'change-me']);

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid environment configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
  }
}

function strongSecret(value: string): boolean {
  return value.length >= 32 && !WEAK_SECRET.test(value) && new Set(value).size >= 12;
}

function parseOrigins(raw: string): string[] {
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

function isOrigin(value: string): boolean {
  try {
    const u = new URL(value);
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.origin === value;
  } catch {
    return false;
  }
}

/** Validate the environment. Throws ConfigError listing every problem; never prints a secret's value. */
export function parseEnv(raw: Record<string, string | undefined>) {
  const parsed = EnvSchema.safeParse(raw);
  if (!parsed.success) {
    const fields = parsed.error.flatten().fieldErrors;
    throw new ConfigError(Object.entries(fields).map(([k, msgs]) => `${k}: ${(msgs ?? []).join('; ')}`));
  }
  const d = parsed.data;
  const production = d.NODE_ENV === 'production';
  const problems: string[] = [];

  if (production) {
    // Nothing falls back to a development default in production: every secret is set, and strong.
    if (!d.JWT_ACCESS_SECRET || !strongSecret(d.JWT_ACCESS_SECRET)) {
      problems.push('JWT_ACCESS_SECRET must be set to a random value of at least 32 characters (e.g. openssl rand -base64 48)');
    }
    if (!d.JWT_REFRESH_SECRET || !strongSecret(d.JWT_REFRESH_SECRET)) {
      problems.push('JWT_REFRESH_SECRET must be set to a random value of at least 32 characters');
    }
    if (d.JWT_ACCESS_SECRET && d.JWT_ACCESS_SECRET === d.JWT_REFRESH_SECRET) {
      problems.push('JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must differ');
    }
    if (!d.DATABASE_URL) {
      problems.push('DATABASE_URL must be set');
    } else {
      const db = new URL(d.DATABASE_URL);
      if (WEAK_DB_PASSWORDS.has(decodeURIComponent(db.password).toLowerCase())) {
        problems.push('DATABASE_URL has an empty or default password');
      }
      if (/_test$/.test(db.pathname)) problems.push('DATABASE_URL points at a test database');
    }
    if (d.CORS_ORIGIN !== undefined) {
      const origins = parseOrigins(d.CORS_ORIGIN);
      if (origins.some((o) => o === '*' || !isOrigin(o) || !o.startsWith('https://'))) {
        problems.push('CORS_ORIGIN must list exact https:// origins (no "*", no path); leave it empty when the web app is served from the API origin');
      }
    }
    if (!d.FBR_MODE) problems.push('FBR_MODE must be set explicitly in production (off, sandbox or production)');
    if (d.DEV_DEMO_PASSWORD) problems.push('DEV_DEMO_PASSWORD must not be set in production (demo users are development only)');
  } else if (d.CORS_ORIGIN !== undefined && parseOrigins(d.CORS_ORIGIN).some((o) => o === '*' || !isOrigin(o))) {
    problems.push('CORS_ORIGIN must list exact origins such as http://localhost:5173 (no "*")');
  }

  const fbrMode = d.FBR_MODE ?? (production ? 'off' : 'sandbox');
  if (fbrMode !== 'off') {
    const credentialsRequired = production || fbrMode === 'production' || Boolean(d.FBR_BASE_URL || d.FBR_TOKEN);
    if (credentialsRequired && (!d.FBR_BASE_URL || !d.FBR_TOKEN)) {
      problems.push('FBR_BASE_URL and FBR_TOKEN are required for the PRAL connector');
    }
    if (d.FBR_BASE_URL) {
      const endpoint = new URL(d.FBR_BASE_URL);
      if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
        problems.push('FBR_BASE_URL must be an HTTPS submission endpoint without credentials, query, or fragment');
      }
    }
  }
  if (problems.length > 0) throw new ConfigError(problems);

  return {
    ...d,
    DATABASE_URL: d.DATABASE_URL ?? DEV_DATABASE_URL,
    JWT_ACCESS_SECRET: d.JWT_ACCESS_SECRET ?? DEV_ACCESS_SECRET,
    JWT_REFRESH_SECRET: d.JWT_REFRESH_SECRET ?? DEV_REFRESH_SECRET,
    /** Allowed cross-origin browser origins (empty = same origin only). */
    CORS_ORIGINS: parseOrigins(d.CORS_ORIGIN ?? (production ? '' : DEV_CORS_ORIGIN)),
    LOG_LEVEL: d.LOG_LEVEL ?? (d.NODE_ENV === 'test' ? 'silent' : 'info'),
    FBR_MODE: fbrMode,
  } as const;
}

export type Env = ReturnType<typeof parseEnv>;

function loadEnv(): Env {
  try {
    return parseEnv(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
}

export const env = loadEnv();

export const databaseUrl = env.NODE_ENV === 'test' ? env.DATABASE_URL_TEST : env.DATABASE_URL;
