# Versions come from /versions.env via compose build args.
ARG NODE_VERSION
FROM node:${NODE_VERSION}-trixie-slim AS node

FROM mcr.microsoft.com/devcontainers/rust:1-trixie
ARG RUST_VERSION
ARG POSTGRES_VERSION
ARG LARAVEL_CLI_VERSION

# Node + npm from the official image
COPY --from=node /usr/local/bin/node /usr/local/bin/
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

# psql matching the server major version (PGDG repo), musl tools for static builds
RUN apt-get update && export DEBIAN_FRONTEND=noninteractive \
    && apt-get install -y --no-install-recommends postgresql-common musl-tools \
    && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y \
    && apt-get install -y --no-install-recommends "postgresql-client-${POSTGRES_VERSION}" \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /opt/cargo-target /home/vscode/.claude \
    && chown vscode:vscode /opt/cargo-target /home/vscode/.claude

USER vscode
RUN rustup toolchain install "${RUST_VERSION}" --profile minimal \
        --component clippy,rustfmt,rust-src,rust-analyzer \
    && rustup default "${RUST_VERSION}"
# Pinned Laravel CLI -> ~/.laravel/bin, self-update disabled so it stays pinned
RUN curl -fsSL "https://github.com/laravel/cli-releases/releases/download/v${LARAVEL_CLI_VERSION}/laravel-cli-installer.sh" \
    | LARAVEL_CLI_DISABLE_UPDATE=1 sh
ENV PATH="/home/vscode/.laravel/bin:${PATH}"
USER root
