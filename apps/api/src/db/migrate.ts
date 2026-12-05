// Applies SQL files in src/db/migrations in name order, once each, tracked in core.schema_migrations.
// Migration files are append-only: never edit a file that has been applied anywhere; add a new one.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { databaseUrl } from '../config/env';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');

/** Migration files shipped with this build, in apply order. */
export async function migrationFiles(): Promise<string[]> {
  return (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
}

export interface MigrationStatus {
  /** Files in this build not yet applied to the database. */
  pending: string[];
  /** Applied to the database but unknown to this build (the database is newer than the code). */
  unknown: string[];
}

/** Compare the build's migration files with core.schema_migrations (for /ready and the deploy check). */
export async function migrationStatus(q: Pick<pg.Pool, 'query'>): Promise<MigrationStatus> {
  const files = await migrationFiles();
  const res = await q.query<{ name: string }>('SELECT name FROM core.schema_migrations');
  const applied = new Set(res.rows.map((r) => r.name));
  const known = new Set(files);
  return {
    pending: files.filter((f) => !applied.has(f)),
    unknown: [...applied].filter((f) => !known.has(f)).sort(),
  };
}

/** Startup check: the message the API stops with when the database lacks migrations of this build. */
export function migrationsBehindMessage(pending: number): string {
  return `Database is ${pending} migration${pending === 1 ? '' : 's'} behind — run pnpm db:migrate (production image: node dist/migrate.js)`;
}

/**
 * Dev safety (owner 05-12): the message the API refuses to start with when the database lacks migrations of this
 * build, or null when every migration is applied. A database without core.schema_migrations is behind by every
 * file. Any other error (database unreachable) is thrown to the caller.
 */
export async function migrationsBehind(q: Pick<pg.Pool, 'query'>): Promise<string | null> {
  let pending: number;
  try {
    pending = (await migrationStatus(q)).pending.length;
  } catch (err) {
    if ((err as { code?: string }).code !== '42P01') throw err; // undefined_table: never migrated
    pending = (await migrationFiles()).length;
  }
  return pending === 0 ? null : migrationsBehindMessage(pending);
}

export async function migrate(connectionString = databaseUrl): Promise<string[]> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query('CREATE SCHEMA IF NOT EXISTS core');
    await client.query(
      'CREATE TABLE IF NOT EXISTS core.schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())',
    );
    const done = new Set(
      (await client.query<{ name: string }>('SELECT name FROM core.schema_migrations')).rows.map((r) => r.name),
    );
    const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      const body = await readFile(path.join(dir, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(body);
        await client.query('INSERT INTO core.schema_migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
      }
    }
  } finally {
    await client.end();
  }
  return applied;
}
// Command line: db/migrate-cli.ts (kept apart so that importing this module, e.g. for /ready, never migrates).
