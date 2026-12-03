// Production build of the API (M10 item 6): one ES module per command in dist/, with @albert/shared (TypeScript
// source) bundled in and every npm dependency left external (installed in the image by `pnpm deploy --prod`).
// The SQL migrations are copied to dist/migrations, where db/migrate.ts looks for them next to the bundle.
import { build } from 'esbuild';
import { cp, readFile, rm } from 'node:fs/promises';

const pkg = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
const external = Object.keys(pkg.dependencies).filter((d) => d !== '@albert/shared');

const entries = {
  server: 'src/server.ts',
  migrate: 'src/db/migrate-cli.ts',
  'seed-reference': 'src/db/seed-reference.ts',
  'bootstrap-admin': 'src/db/bootstrap-admin.ts',
  'bootstrap-qa-manager': 'src/db/bootstrap-qa-manager.ts',
  'unlock-user': 'src/db/unlock-user.ts',
};

await rm('dist', { recursive: true, force: true });
await build({
  entryPoints: entries,
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: [...external, ...external.map((d) => `${d}/*`)],
  sourcemap: true,
  legalComments: 'none',
  logLevel: 'info',
});
await cp('src/db/migrations', 'dist/migrations', { recursive: true });
console.log(`Built ${Object.keys(entries).length} entry points and copied the migrations to dist/migrations`);
