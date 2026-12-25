FROM node:22.23.4-alpine AS deps
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9 --activate
COPY package.json pnpm-lock.yaml .npmrc ./
RUN pnpm install --frozen-lockfile

FROM node:22.23.4-alpine AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9 --activate
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# The build needs slightly more than Node's default 2 GB heap.
RUN NODE_OPTIONS=--max-old-space-size=3072 pnpm build

# The migrator needs only drizzle-orm and pg, so ship one bundled file instead
# of the whole node_modules tree. Some of pg is CommonJS, hence the require shim.
FROM deps AS migrate-bundle
COPY db ./db
RUN node_modules/.bin/esbuild db/migrate.mjs --bundle --platform=node --format=esm \
  --external:pg-native --outfile=migrate.bundle.mjs \
  --banner:js="import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"

FROM node:22.23.4-alpine AS migrate
WORKDIR /app
COPY --from=migrate-bundle /app/migrate.bundle.mjs ./db/migrate.mjs
COPY db/migrations ./db/migrations
# drizzle-kit migrate hangs in non-TTY; use the programmatic migrator instead.
CMD ["node", "db/migrate.mjs"]

FROM node:22.23.4-alpine AS run
WORKDIR /app
COPY --from=build /app/.output ./.output
EXPOSE 3000
ENV HOST=0.0.0.0 PORT=3000
CMD ["node", ".output/server/index.mjs"]
