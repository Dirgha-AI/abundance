# Multi-stage Dockerfile for Abundance Protocol 2.0
# Stage 1: Build frontend + typecheck
# Stage 2: Runtime image

FROM node:20-alpine AS builder

WORKDIR /app

# Copy dependency files first for layer caching. `.npmrc` must come too: it
# carries `legacy-peer-deps=true`, without which `npm ci` refuses to resolve
# @gnosis.pm/safe-contracts' ethers@5 peer against this project's ethers@6.
COPY package.json package-lock.json bun.lock* .npmrc ./
RUN npm ci --no-audit --no-fund

# Copy source code
COPY . .

# Run TypeScript type check (fails the build on type errors)
RUN npx tsc --noEmit

# Build the Vite frontend
RUN npm run build

# tsc emits CommonJS while the root package.json is ESM for Vite. The marker is
# written in the builder so it travels with the copied dist/ layer.
RUN printf '{"type":"commonjs"}\n' > dist/package.json

# Stage 2: Runtime
FROM node:20-alpine AS runner

WORKDIR /app

# Install dumb-init for proper signal handling
RUN apk add --no-cache dumb-init

# Copy only production dependencies and built artifacts, owned by the
# unprivileged `node` user (uid 1000) that ships with the base image.
COPY --chown=node:node --from=builder /app/node_modules ./node_modules
COPY --chown=node:node --from=builder /app/dist ./dist
COPY --chown=node:node --from=builder /app/src ./src
COPY --chown=node:node --from=builder /app/package.json ./

# The root package.json declares "type": "module" for the Vite frontend, while
# tsc emits CommonJS into dist/. Without this marker Node loads
# dist/daemon/index.js as ESM and the process dies on its first line with
# "exports is not defined in ES module scope" - the image built, but the daemon
# never started. Mark the compiled output as CommonJS, which is what it is.
COPY --chown=node:node --from=builder /app/dist/package.json ./dist/package.json

# The DAO commit-reveal store writes proposals under $HOME/.dirgha (see
# src/dao/commit-reveal.ts). Create it up front so the daemon never needs root.
RUN mkdir -p /home/node/.dirgha && chown -R node:node /home/node/.dirgha

# Drop privileges: never run the daemon as root.
USER node

# Expose the API port
EXPOSE 3000

# Health check.
#
# Uses Node's built-in fetch against the public /health route rather than wget:
# node:20-alpine ships BusyBox wget, which does not support --no-verbose/--tries,
# and /api/bank/state requires authentication (401 without a token), so neither
# could ever report the container healthy.
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "dist/daemon/index.js"]
