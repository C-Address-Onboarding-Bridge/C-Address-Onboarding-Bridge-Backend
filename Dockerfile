FROM node:20-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY api/ api/
COPY sdk/ sdk/
COPY hooks/package.json hooks/
RUN npm ci && npm run build --workspaces

FROM node:20-alpine
WORKDIR /app
COPY package.json package-lock.json ./
COPY api/package.json api/
COPY sdk/package.json sdk/
COPY hooks/package.json hooks/
RUN npm ci --omit=dev --workspace=api --workspace=sdk
COPY --from=build /app/api/dist/ api/dist/
EXPOSE 3001
# Contract deployment records (scripts/deploy-contract.sh writes
# deployments/deployment-<network>.json); /api/v1/version reads the expected
# WASM hash from it (#1190).
COPY deployments/ deployments/
# The commit this image was built from, reported by /api/v1/version and as the
# error-reporting release (#1189, #1190). Last, so it only busts this layer.
ARG GIT_SHA=unknown
ENV GIT_SHA=$GIT_SHA
CMD ["node", "api/dist/index.js"]
