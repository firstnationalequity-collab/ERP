# Web app image (M10 item 6): build the SPA with Node 26, serve the static files with unprivileged nginx.
# Build from the repository root:  docker build -f apps/web/Dockerfile -t albert-web .
# No configuration or secret is baked in: the SPA calls /api on its own origin, proxied to the api container.

FROM node:26-bookworm-slim AS build
ENV CI=true
# pnpm version from package.json "packageManager" (Node 26 ships without corepack).
RUN npm install -g pnpm@10.28.0
WORKDIR /repo
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc* ./
COPY packages/shared/package.json packages/shared/
COPY apps/web/package.json apps/web/
COPY apps/api/package.json apps/api/
RUN pnpm install --frozen-lockfile --filter @albert/web...
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/web apps/web
RUN pnpm --filter @albert/web build

FROM nginxinc/nginx-unprivileged:1.27-alpine AS runtime
# Runs as the image's non-root "nginx" user (uid 101) on port 8080.
COPY infra/nginx/web.conf /etc/nginx/conf.d/default.conf
COPY --from=build /repo/apps/web/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --retries=3 CMD wget -q -O /dev/null http://127.0.0.1:8080/ || exit 1
