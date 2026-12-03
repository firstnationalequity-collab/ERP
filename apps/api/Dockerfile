# API image (M10 item 6): multi-stage, Node 26, runs as a non-root user.
# Build from the repository root:  docker build -f apps/api/Dockerfile -t albert-api .
# No secret or .env is copied: every setting comes from the environment at run time (config/env.ts refuses to
# start in production without strong secrets). One image runs the API and the one-off commands:
#   node dist/server.js            the API (default)
#   node dist/migrate.js           apply migrations
#   node dist/seed-reference.js    production reference data (roles, permissions, series, approval rules, chart)
#   node dist/bootstrap-admin.js   one-time first admin from INITIAL_ADMIN_PASSWORD
#   node dist/bootstrap-qa-manager.js --user <code> --reason "<why>"

FROM node:26-bookworm-slim AS deps
ENV CI=true
# pnpm version from package.json "packageManager" (Node 26 ships without corepack).
RUN npm install -g pnpm@10.28.0
WORKDIR /repo
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc* ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --filter @albert/api...

FROM deps AS build
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/api apps/api
RUN pnpm --filter @albert/api build \
 && pnpm --filter @albert/api deploy --prod --legacy /out \
 && cp -r apps/api/dist /out/dist

FROM node:26-bookworm-slim AS runtime
ENV NODE_ENV=production PORT=4000 STORAGE_DIR=/data/storage
RUN apt-get update && apt-get install -y --no-install-recommends tini && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 10001 albert && useradd --system --uid 10001 --gid albert --home /app albert \
 && mkdir -p /data/storage && chown albert:albert /data/storage
WORKDIR /app
COPY --from=build --chown=root:root /out/node_modules ./node_modules
COPY --from=build --chown=root:root /out/package.json ./package.json
COPY --from=build --chown=root:root /out/dist ./dist
USER albert
EXPOSE 4000
VOLUME ["/data/storage"]
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/api/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/server.js"]
