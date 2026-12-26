# BuildKit builds the UI once for the personal and team targets.
# Writable source mounts are temporary. No layer retains the UI compiler,
# native build tools or development dependencies. Only npm downloads are
# cached. Use a credential-free registry and the checked-in lockfiles.
ARG NPM_REGISTRY=https://registry.npmjs.org
ARG NPM_CONFIG_OFFLINE=false
FROM node:22-bookworm-slim AS web-builder
ARG NPM_REGISTRY
ARG NPM_CONFIG_OFFLINE
RUN --mount=type=bind,source=ui,target=/build/ui,rw \
    --mount=type=cache,id=pi-remote-npm-v1,target=/root/.npm,sharing=locked \
    cd /build/ui \
 && npm ci --prefer-offline --no-fund --no-audit --registry="$NPM_REGISTRY" --replace-registry-host=always \
 && npm run build

FROM node:22-bookworm-slim AS server-base
ARG NPM_REGISTRY
ARG NPM_CONFIG_OFFLINE
ENV NODE_ENV=production
WORKDIR /app
# These files are static. Keep them root-owned and readable by the service.
RUN --mount=type=bind,target=/kit \
    --mount=type=bind,from=web-builder,source=/build/web,target=/compiled \
    --mount=type=cache,id=pi-remote-npm-v1,target=/root/.npm,sharing=locked \
    cp /kit/package.json /kit/package-lock.json /kit/LICENSE ./ \
 && npm ci --omit=dev --ignore-scripts --prefer-offline --no-fund --no-audit --registry="$NPM_REGISTRY" --replace-registry-host=always \
 && cp -R /kit/relay ./relay \
 && cp -R /compiled ./web \
 && mkdir -p ./deploy/docker ./deploy/lib \
 && chmod -R a+rX /app

FROM server-base AS team
RUN --mount=type=bind,target=/kit \
    cp -R /kit/team ./team \
 && cp /kit/deploy/team.cjs ./deploy/ \
 && cp /kit/deploy/docker/team-tls.cjs ./deploy/docker/ \
 && chmod -R a+rX ./team ./deploy \
 && install -d -m 0700 -o node -g node /home/node/.pi-remote-team
ENV HOME=/home/node
USER node
EXPOSE 8443
ENTRYPOINT ["node", "deploy/team.cjs"]
CMD ["serve"]

# Personal service remains the default target. Team commands and storage
# are absent. LAN and temporary-domain QR tools stay local to this image.
FROM server-base AS relay
RUN --mount=type=bind,target=/kit \
    cp /kit/deploy/qrcode.js /kit/deploy/qr.cjs ./deploy/ \
 && cp /kit/deploy/lib/local-qr.cjs ./deploy/lib/ \
 && cp /kit/deploy/docker/pre-upgrade-check.cjs ./deploy/docker/ \
 && chmod -R a+rX ./deploy \
 && mkdir -p /app/data/rooms /app/data/accounts /app/logs \
 && chown -R node:node /app/data /app/logs
USER node
EXPOSE 7001 7002
CMD ["node", "relay/server.js"]
