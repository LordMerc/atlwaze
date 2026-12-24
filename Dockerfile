# ---- Build the web app and bundle the API ----
FROM node:22-alpine AS builder
WORKDIR /app

# Pinned, because an unpinned corepack would pull whichever pnpm major is newest.
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@10.10.0 --activate

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm run build

# Bundles the API and its dependencies into one file, so the final image needs no node_modules.
# esbuild is the lockfile's copy (used by Vite and tsx), at the path where pnpm hoists it.
# The banner gives bundled CommonJS packages, such as Express, a working require().
RUN node_modules/.pnpm/node_modules/esbuild/bin/esbuild server/index.ts \
      --bundle --platform=node --target=node22 --format=esm \
      --outfile=dist-server/index.mjs \
      --banner:js="import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"

# ---- Run ----
FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production PORT=3001

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/dist-server ./dist-server

USER node
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO /dev/null "http://127.0.0.1:${PORT}/api/health" || exit 1

CMD ["node", "dist-server/index.mjs"]
