FROM node:22.23.4-bookworm-slim AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9 --activate
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
# pnpm installs both libc builds of the Claude binary (~290 MB each) because the
# packages declare no libc. This image is glibc, so drop the musl one.
RUN pnpm build && pnpm prune --prod \
  && rm -rf node_modules/.pnpm/@anthropic-ai+claude-agent-sdk-linux-*-musl@* \
  && test -x node_modules/.pnpm/node_modules/@anthropic-ai/claude-agent-sdk-linux-$(node -p process.arch)/claude

FROM node:22.23.4-bookworm-slim AS run
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/* \
  && useradd --create-home --uid 10001 runner \
  && mkdir -p /data && chown runner:runner /data
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
USER runner
ENV RUNNER_HOME=/data CLAUDE_CONFIG_DIR=/data/claude CODEX_HOME=/data/codex-home HOME=/home/runner RUNNER_PORT=8080
EXPOSE 8080
# bash's /dev/tcp rather than node: starting a Node process per probe is costly
# on a small server.
HEALTHCHECK --interval=30s --timeout=3s --start-period=30s --start-interval=2s --retries=3 \
  CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/8080 && printf 'GET /health HTTP/1.0\\r\\n\\r\\n' >&3 && head -1 <&3 | grep -q ' 200 '"]
CMD ["node", "dist/server.js"]
