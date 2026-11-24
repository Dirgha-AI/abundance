# Multi-stage Dockerfile for Abundance Protocol 2.0
# Stage 1: Build frontend + typecheck
# Stage 2: Runtime image

FROM node:20-alpine AS builder

WORKDIR /app

# Copy dependency files first for layer caching
COPY package.json package-lock.json bun.lock* ./
RUN npm ci --no-audit --no-fund

# Copy source code
COPY . .

# Run TypeScript type check (fails the build on type errors)
RUN npx tsc --noEmit

# Build the Vite frontend
RUN npm run build

# Stage 2: Runtime
FROM node:20-alpine AS runner

WORKDIR /app

# Install dumb-init for proper signal handling
RUN apk add --no-cache dumb-init

# Copy only production dependencies and built artifacts
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/src ./src
COPY --from=builder /app/package.json ./

# Expose the API port
EXPOSE 3000

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:3000/api/bank/state || exit 1

ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "dist/daemon/index.js"]
