// Entry point for `pnpm db:migrate` / `node dist/migrate.js`: applies pending migrations (db/migrate.ts).
import { migrate } from './migrate';

migrate()
  .then((applied) => {
    console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date');
  })
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
