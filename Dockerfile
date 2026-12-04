# syntax=docker/dockerfile:1
# Versions come from versions.env:
#   docker build $(grep -E '^[A-Z_]+=' versions.env | sed 's/^/--build-arg /') -t laravel-app .
#   docker run --rm -p 8000:8000 --env-file .env.production laravel-app
#
# Static musl binary + mimalloc, shipped FROM scratch.
# The binary is the entrypoint, so app commands work directly:
#   docker run --rm --env-file .env.production laravel-app migrate --force
#   docker run --rm --env-file .env.production laravel-app queue:work

##############################################################################
## Build (Rust + frontend assets)
##############################################################################
ARG RUST_VERSION
ARG NODE_VERSION
FROM node:${NODE_VERSION}-alpine AS node

FROM rust:${RUST_VERSION}-alpine AS builder

RUN apk add --no-cache musl-dev clang lld make git ca-certificates libstdc++
COPY --from=node /usr/local/bin/node /usr/local/bin/
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

WORKDIR /app

# Frontend deps first for better layer caching
COPY package.json package-lock.json* ./
RUN npm ci

COPY . ./

RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/app/target \
    set -eux; \
    BIN="$(sed -n 's/^name *= *"\(.*\)"/\1/p' Cargo.toml | head -1)"; \
    cargo build --release --locked; \
    mkdir -p /out; \
    cp "target/release/${BIN}" /out/app; \
    # Fail the build if the binary is not fully static
    ! ldd /out/app 2>/dev/null | grep -q '=>'

RUN npm run build && mkdir -p storage

##############################################################################
## Runtime files (certs, tz, user)
##############################################################################
FROM alpine:latest AS files

RUN apk add --no-cache ca-certificates mailcap tzdata && update-ca-certificates

ENV USER=app
ENV UID=10001
RUN adduser \
    --disabled-password \
    --gecos "" \
    --home "/nonexistent" \
    --shell "/sbin/nologin" \
    --no-create-home \
    --uid "${UID}" \
    "${USER}"

##############################################################################
## Final image
##############################################################################
FROM scratch

COPY --from=files --chmod=444 /etc/passwd /etc/group /etc/mime.types /etc/
COPY --from=files --chmod=444 /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=files /usr/share/zoneinfo /usr/share/zoneinfo

WORKDIR /app
COPY --from=builder /out/app /app/server
COPY --from=builder /app/public /app/public
COPY --from=builder /app/resources/views /app/resources/views
# storage/ must stay writable (use an S3 disk for uploads in production)
COPY --from=builder --chown=10001:10001 /app/storage /app/storage

ENV APP_ENV=production \
    APP_DEBUG=false \
    APP_BASE_PATH=/app \
    SERVER_HOST=0.0.0.0 \
    SERVER_PORT=8000

USER app:app
EXPOSE 8000
# Health check endpoint: GET /up (no shell/curl in scratch; probe from the orchestrator)
ENTRYPOINT ["/app/server"]
