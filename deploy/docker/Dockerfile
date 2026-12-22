# Pi-Remote relay image (2-stage build).
#
# Stage 1 builds the static web UI from ui/ into /build/web.
# Stage 2 ships relay/, the built web/ bundle, production dependencies
# (ws, pure JS), deploy/docker/pre-upgrade-check.cjs, and LICENSE.
# Base image tracks the engines field in package.json (node >= 22.18).
# The build cache contains package downloads only. Keep the registry URL
# credential-free. Package integrity is still checked against the lockfiles.
ARG NPM_REGISTRY=https://registry.npmjs.org
ARG NPM_CONFIG_OFFLINE=false
FROM node:22-bookworm-slim AS web-builder
ARG NPM_REGISTRY
ARG NPM_CONFIG_OFFLINE

WORKDIR /build/ui
COPY ui/package.json ui/package-lock.json ./
RUN --mount=type=cache,id=pi-remote-npm-v1,target=/root/.npm,sharing=locked \
    npm ci --prefer-offline --no-fund --no-audit --registry="$NPM_REGISTRY" --replace-registry-host=always
COPY ui/ ./
RUN npm run build

FROM node:22-bookworm-slim
ARG NPM_REGISTRY
ARG NPM_CONFIG_OFFLINE

ENV NODE_ENV=production
WORKDIR /app

# Production dependencies first, so this layer stays cached across
# code-only rebuilds. Installed as root; the runtime never writes here.
COPY package.json package-lock.json ./
RUN --mount=type=cache,id=pi-remote-npm-v1,target=/root/.npm,sharing=locked \
    npm ci --omit=dev --prefer-offline --no-fund --no-audit --registry="$NPM_REGISTRY" --replace-registry-host=always

# Relay code, built static web UI, local QR helper (optional for LAN/temporary-domain
# local deployments), the pre-upgrade check helper, and the license. Never copy
# deploy/docker/.env or local config into the image.
COPY --chown=node:node relay/ ./relay/
COPY --from=web-builder --chown=node:node /build/web ./web/
COPY --chown=node:node deploy/qrcode.js ./deploy/qrcode.js
COPY --chown=node:node deploy/qr.cjs ./deploy/qr.cjs
COPY --chown=node:node deploy/lib/local-qr.cjs ./deploy/lib/local-qr.cjs
COPY --chown=node:node deploy/docker/pre-upgrade-check.cjs ./deploy/docker/pre-upgrade-check.cjs
COPY --chown=node:node LICENSE ./

# /app/data is the compose volume mount point (accounts index under
# data/accounts, room transcripts under data/rooms). /app/logs only
# needs to exist and be creatable by the runtime user.
RUN mkdir -p /app/data/rooms /app/data/accounts /app/logs \
 && chown -R node:node /app/data /app/logs /app/deploy

# Run unprivileged. The relay writes only to data/ and logs/.
USER node

# 7001 = local (extension) channel, 7002 = viewer channel + /healthz.
EXPOSE 7001 7002

CMD ["node", "relay/server.js"]
