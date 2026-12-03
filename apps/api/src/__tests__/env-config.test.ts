// M10 item 3: production configuration refusals (config/env.ts parseEnv). Each refusal names the variable and
// never prints the secret's value.
import { describe, expect, it } from 'vitest';
import { ConfigError, parseEnv } from '../config/env';

const STRONG_ACCESS = 'Zq8v1N3pL0xR7tY5wK2mJ9cB4hF6dS3aG8uE1oI7';
const STRONG_REFRESH = 'Pp4Lm7Qw2Xz9Rt5Yv1Bn8Kc3Hd6Jf0Gs2Ae7Uo4';

/** A production environment that passes; each test breaks one thing. */
function production(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgres://albert_app:Vh3-long-db-Pass-9x@db:5432/albert_erp',
    JWT_ACCESS_SECRET: STRONG_ACCESS,
    JWT_REFRESH_SECRET: STRONG_REFRESH,
    CORS_ORIGIN: 'https://erp.example.com',
    FBR_MODE: 'off',
    ...overrides,
  };
}

function problemsOf(raw: Record<string, string | undefined>): string[] {
  try {
    parseEnv(raw);
  } catch (err) {
    if (err instanceof ConfigError) return err.problems;
    throw err;
  }
  return [];
}

describe('production configuration', () => {
  it('starts with strong secrets, a real database password, https origins and an explicit FBR mode', () => {
    const env = parseEnv(production());
    expect(env.CORS_ORIGINS).toEqual(['https://erp.example.com']);
    expect(env.FBR_MODE).toBe('off');
    expect(env.LOG_LEVEL).toBe('info');
  });

  it('allows an empty CORS_ORIGIN (web app served from the API origin): no cross-origin browser access at all', () => {
    expect(parseEnv(production({ CORS_ORIGIN: '' })).CORS_ORIGINS).toEqual([]);
  });

  it('refuses missing JWT secrets instead of falling back to the development ones', () => {
    const problems = problemsOf(production({ JWT_ACCESS_SECRET: undefined, JWT_REFRESH_SECRET: undefined }));
    expect(problems.join('\n')).toMatch(/JWT_ACCESS_SECRET/);
    expect(problems.join('\n')).toMatch(/JWT_REFRESH_SECRET/);
  });

  it.each([
    ['the development default', 'dev-only-access-secret-change-me-0000000'],
    ['the .env.example placeholder', 'change-me-at-least-32-characters-long-xxxx'],
    ['the CI value', 'ci-only-access-secret-0000000000000000000000'],
    ['a long but repetitive value', 'a'.repeat(20) + 'b'.repeat(20)],
  ])('refuses a weak JWT secret: %s', (_label, secret) => {
    expect(problemsOf(production({ JWT_ACCESS_SECRET: secret })).join('\n')).toMatch(/JWT_ACCESS_SECRET/);
  });

  it('refuses the same secret for access and refresh tokens', () => {
    expect(problemsOf(production({ JWT_REFRESH_SECRET: STRONG_ACCESS }))).toContain('JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must differ');
  });

  it('refuses a missing DATABASE_URL, a default database password, and a test database', () => {
    expect(problemsOf(production({ DATABASE_URL: undefined }))).toContain('DATABASE_URL must be set');
    expect(problemsOf(production({ DATABASE_URL: 'postgres://albert:albert@db:5432/albert_erp' }))).toContain('DATABASE_URL has an empty or default password');
    expect(problemsOf(production({ DATABASE_URL: 'postgres://albert@db:5432/albert_erp' }))).toContain('DATABASE_URL has an empty or default password');
    expect(problemsOf(production({ DATABASE_URL: 'postgres://u:Vh3-long-db-Pass-9x@db:5432/albert_erp_test' }))).toContain('DATABASE_URL points at a test database');
  });

  it.each(['*', 'http://erp.example.com', 'https://erp.example.com/app', 'https://a.example.com,*'])('refuses CORS_ORIGIN %s', (origin) => {
    expect(problemsOf(production({ CORS_ORIGIN: origin })).join('\n')).toMatch(/CORS_ORIGIN/);
  });

  it('requires FBR_MODE to be set explicitly', () => {
    expect(problemsOf(production({ FBR_MODE: undefined }))).toContain('FBR_MODE must be set explicitly in production (off, sandbox or production)');
  });

  it('requires the PRAL endpoint and token when FBR is on, over HTTPS', () => {
    expect(problemsOf(production({ FBR_MODE: 'production' }))).toContain('FBR_BASE_URL and FBR_TOKEN are required for the PRAL connector');
    expect(problemsOf(production({ FBR_MODE: 'production', FBR_BASE_URL: 'http://pral.example/api', FBR_TOKEN: 't' })).join('\n')).toMatch(/HTTPS/);
  });

  it('refuses DEV_DEMO_PASSWORD in production (demo users are development only)', () => {
    expect(problemsOf(production({ DEV_DEMO_PASSWORD: 'Demo-Password-1' })).join('\n')).toMatch(/DEV_DEMO_PASSWORD/);
  });

  it('lists every problem at once and never prints a secret value', () => {
    const weak = 'dev-only-access-secret-change-me-0000000';
    let message = '';
    try {
      parseEnv(production({ JWT_ACCESS_SECRET: weak, FBR_MODE: undefined, DATABASE_URL: 'postgres://albert:albert@db/albert_erp' }));
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/JWT_ACCESS_SECRET[\s\S]*DATABASE_URL[\s\S]*FBR_MODE/);
    expect(message).not.toContain(weak);
    expect(message).not.toContain('albert:albert');
  });
});

describe('development and test configuration', () => {
  it('keeps the local defaults so a fresh checkout runs', () => {
    const env = parseEnv({ NODE_ENV: 'development' });
    expect(env.JWT_ACCESS_SECRET).toMatch(/^dev-only/);
    expect(env.CORS_ORIGINS).toEqual(['http://localhost:5173']);
    expect(env.FBR_MODE).toBe('sandbox');
  });

  it('still refuses a wildcard origin', () => {
    expect(problemsOf({ NODE_ENV: 'development', CORS_ORIGIN: '*' }).join('\n')).toMatch(/CORS_ORIGIN/);
  });
});
