# syntax=docker/dockerfile:1
# Multi-stage image for the WS-B control plane.
#
# BUILD CONTEXT: the REPOSITORY ROOT (so both the WS-E mobile login bundle
# and the CR-DESK-001 static mobile app bundle can be copied in). Build with:
#   docker build -f cloud/control-plane/Dockerfile -t <tag> .
# CI (WS-C) must run `pnpm build:mobile` first so both `dist-mobile-login/`
# and `dist-mobile/` exist at the repo root.
# Tagging ({REGISTRY}/idbots/control-plane:{version}-{commit7}) is WS-C CI's job.

FROM node:24-bookworm-slim AS build
WORKDIR /app
# Toolchain for the better-sqlite3 native build (used when no prebuilt
# binary is available for the target platform).
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
RUN corepack enable
COPY cloud/control-plane/package.json cloud/control-plane/pnpm-workspace.yaml cloud/control-plane/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY cloud/control-plane/tsconfig.json cloud/control-plane/tsconfig.build.json ./
COPY cloud/control-plane/src ./src
RUN pnpm build

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
# node:24-bookworm-slim already ships a "node" user/group at uid/gid 1000, so a
# bare `groupadd -g 1000` exits 4 ("GID already exists"). Rename whatever owns
# 1000 instead, and only create it when the slot is free — the runtime must keep
# uid/gid 1000 because the tenant volume is created 1000:1000.
RUN set -eux; \
    if getent group 1000 >/dev/null; then \
      groupmod -n idbots "$(getent group 1000 | cut -d: -f1)"; \
    else \
      groupadd -g 1000 idbots; \
    fi; \
    if getent passwd 1000 >/dev/null; then \
      usermod -l idbots -g idbots -d /home/idbots -m "$(getent passwd 1000 | cut -d: -f1)"; \
    else \
      useradd -u 1000 -g idbots -m idbots; \
    fi
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules ./node_modules
# WS-E's login bundle + CR-DESK-001 static mobile app bundle (both built by
# `pnpm build:mobile` before the image build).
COPY dist-mobile-login/ ./dist-mobile-login/
COPY dist-mobile/ ./dist-mobile/
# Placeholder served when dist-mobile-login is absent — harmless to ship.
COPY cloud/control-plane/static-login/ ./static-login/
USER 1000
EXPOSE 8080 9100
CMD ["node", "dist/main.js"]
