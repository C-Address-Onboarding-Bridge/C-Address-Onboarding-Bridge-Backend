FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY api/ api/
COPY sdk/ sdk/
COPY hooks/package.json hooks/
RUN npm ci && npm run build --workspaces

FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
COPY api/package.json api/
COPY sdk/package.json sdk/
COPY hooks/package.json hooks/
RUN npm ci --omit=dev --workspace=api --workspace=sdk
COPY --from=build /app/api/dist/ api/dist/

# Run unprivileged (#1248). Application files stay owned by root and are only
# readable by the `node` user (uid 1000, from the base image), so a
# compromised process cannot modify its own code. The API writes nothing to
# disk at runtime (logs go to stdout), so the container also runs with a
# read-only root filesystem: docker run --read-only --tmpfs /tmp ...
ENV NODE_ENV=production
USER node

EXPOSE 3001

# Probes the full health endpoint: 200 for healthy or degraded, 503 when a
# hard dependency is down. Uses node's fetch, so no curl/wget is needed.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "api/dist/index.js"]
