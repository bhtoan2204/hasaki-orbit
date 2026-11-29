# The platform server (API, web UI, workflow workers). Build context: the repository root.
#   docker build --build-context worker=../hasaki-orbit-worker -t hasaki-orbit-app .
# platform-go has its own image (hasaki-orbit-worker/Dockerfile); this one only carries the small process launcher
# from that module, read through the extra build context `worker` (the hasaki-orbit-worker checkout).

# ---- process launcher (PROCESS_SUPERVISION_ENGINE=go). Same Debian release as the runtime image (glibc).
FROM docker.io/library/golang:1.26-bookworm AS supervise
WORKDIR /src
COPY --from=worker go.mod go.sum ./
RUN go mod download
COPY --from=worker . .
RUN CGO_ENABLED=1 go build -trimpath -ldflags="-s -w" -o /out/platform-supervise ./cmd/platform-supervise

# ---- dependencies. Development packages stay: the server runs TypeScript directly and uses `typescript` at runtime
# (code navigation), and the UI build needs Vite.
FROM docker.io/library/node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# ---- web UI
FROM deps AS web
COPY tsconfig.json ./
COPY shared ./shared
COPY web ./web
COPY scripts/precompress-web.ts ./scripts/precompress-web.ts
RUN npm run build

# ---- runtime
FROM docker.io/library/node:22-bookworm-slim
# git/ssh: repository transport. bubblewrap + util-linux: command sandbox. ripgrep: live code search. tini: reaps the
# agent and verification processes the workers start. Toolchains your repositories need for their own tests (Go, JDK,
# ...) are not included: extend this image for them.
RUN apt-get update && apt-get install -y --no-install-recommends \
      git openssh-client ca-certificates bubblewrap util-linux ripgrep procps tini \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data/repos /data/platform && chown -R node:node /data
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=web /app/web/dist ./web/dist
COPY --from=supervise /out/platform-supervise /usr/local/bin/platform-supervise
COPY package.json tsconfig.json ./
COPY migrations ./migrations
COPY shared ./shared
COPY skills ./skills
COPY src ./src
COPY deploy/config.docker.json ./deploy/config.docker.json
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4545 \
    PLATFORM_CONFIG=/app/deploy/config.docker.json \
    PLATFORM_SUPERVISE_BIN=/usr/local/bin/platform-supervise
EXPOSE 4545
USER node
VOLUME ["/data"]
# Ready = the server answers and reaches its database (GET /api/ready). Migrations run before the port opens.
HEALTHCHECK --interval=10s --timeout=5s --start-period=60s --retries=6 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||4545)+'/api/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["tini", "--"]
CMD ["node", "--use-system-ca", "--disable-warning=ExperimentalWarning", "src/server.ts"]
