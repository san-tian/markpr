# Stage 1: Build Frontend
FROM node:22-slim AS web-builder
WORKDIR /app/web
COPY web/package.json web/package-lock.json* ./
RUN npm ci || npm install
COPY web/ ./
RUN npm run build

# Stage 2: Build Rust single binary (with embedded frontend assets)
FROM rust:1-bookworm AS rust-builder
WORKDIR /app
COPY Cargo.toml Cargo.lock* ./
COPY src/ ./src/
COPY --from=web-builder /app/web/dist ./web/dist
RUN cargo build --release

# Stage 3: Minimal runtime image
FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -r -u 10001 -m markpr

COPY --from=rust-builder /app/target/release/markpr /usr/local/bin/markpr

USER markpr
EXPOSE 3080
ENV MARKPR_BIND=0.0.0.0:3080

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD curl -sf http://127.0.0.1:3080/api/health || exit 1

ENTRYPOINT ["markpr"]
CMD ["serve"]
