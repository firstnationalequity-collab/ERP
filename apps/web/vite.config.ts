import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

// Code splitting (M10 item 7; decisions.md M10). Module screens are split by lazy routes in App.tsx (one chunk
// per module). Libraries go to vendor chunks, which change less often than the app, so browsers keep them
// cached across deploys. Ant Design, its rc-* components, icons and styling import each other, so they stay
// in one chunk: splitting them makes circular chunks whose start-up order Rollup cannot guarantee.
// Rollup module ids use forward slashes on every OS.
const VENDOR_CHUNKS: [string, RegExp][] = [
  ['react', /\/node_modules\/(react|react-dom|scheduler|react-router|react-router-dom|@remix-run)\//],
  ['data', /\/node_modules\/(@tanstack|react-hook-form|@hookform|zod)\//],
  ['antd', /\/node_modules\/(antd|rc-[^/]+|@rc-component|@ant-design|@ctrl|@emotion|stylis|dayjs|classnames)\//],
];

/**
 * Size budget per chunk, minified: 500 kB (Vite's default) for everything except two named chunks with their
 * own cap. exceljs loads only when someone exports to Excel (lib/excel.ts dynamic import); vendor-antd is
 * the UI library itself. A chunk over its budget fails the build, so growth is noticed.
 */
const DEFAULT_BUDGET_KB = 500;
const BUDGETS_KB: [RegExp, number][] = [
  [/^exceljs/, 1000],
  [/^vendor-antd$/, 1300],
];

function chunkBudget(): Plugin {
  return {
    name: 'albert-chunk-budget',
    apply: 'build',
    generateBundle(_options, bundle) {
      const over: string[] = [];
      for (const out of Object.values(bundle)) {
        if (out.type !== 'chunk') continue;
        const kb = Buffer.byteLength(out.code) / 1024;
        const budget = BUDGETS_KB.find(([re]) => re.test(out.name))?.[1] ?? DEFAULT_BUDGET_KB;
        if (kb > budget) over.push(`${out.fileName} ${Math.round(kb)} kB > ${budget} kB`);
      }
      if (over.length > 0) this.error(`Chunk size budget exceeded: ${over.join('; ')}`);
    },
  };
}

export default defineConfig({
  plugins: [react(), chunkBudget()],
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:4000',
    },
  },
  build: {
    sourcemap: false,
    // The budget plugin above is the check; Vite's single generic limit is set to the largest named budget.
    chunkSizeWarningLimit: 1300,
    rollupOptions: {
      output: {
        manualChunks(id) {
          for (const [name, pattern] of VENDOR_CHUNKS) if (pattern.test(id)) return `vendor-${name}`;
          return undefined;
        },
      },
    },
  },
});
