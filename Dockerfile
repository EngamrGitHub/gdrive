# ---------- build stage ----------
FROM node:20-bookworm-slim AS builder
WORKDIR /app

# native deps for better-sqlite3 build
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm ci --omit=dev

# ---------- runtime stage ----------
FROM node:20-bookworm-slim AS runtime
WORKDIR /app

# runtime libs needed by better-sqlite3 prebuilt binary
RUN apt-get update && apt-get install -y --no-install-recommends \
    openssl ca-certificates tini && rm -rf /var/lib/apt/lists/*

COPY --from=builder /app/node_modules ./node_modules
COPY . .

# data + logs live in named volumes (see docker run) so they persist across restarts
VOLUME ["/app/data", "/app/logs"]

# healthcheck: dashboard responds on PORT
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://localhost:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

EXPOSE 3000

# tini = proper PID 1 signal handling so the worker shuts down gracefully
ENTRYPOINT ["/usr/bin/tini", "--"]

# Run BOTH processes via the process manager that ships with PM2.
# (pm2 is a devDependency so install it explicitly here)
RUN npm install pm2@5 --no-save
CMD ["node_modules/.bin/pm2-runtime", "ecosystem.config.cjs"]