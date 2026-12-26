FROM node:22-trixie-slim AS console
WORKDIR /app/frontend
COPY frontend/package*.json ./
RUN npm ci --ignore-scripts --no-fund --no-audit
COPY frontend/ ./
COPY scripts/console-licenses.mjs /app/scripts/
RUN npm run build && node /app/scripts/console-licenses.mjs

FROM debian:trixie-slim AS compiler
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates clang curl git libc6-dev libcurl4-openssl-dev libsqlite3-dev libssl-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV BLOOD_CPU=generic
COPY scripts/blood scripts/blood
COPY package.blood package.lock ./
RUN ./scripts/blood pkg fetch && mkdir -p /app/notices && \
    cp target/blood-*/LICENSE target/blood-*/THIRD-PARTY-NOTICES.md target/blood-*/UNICODE-LICENSE.txt /app/notices/
RUN apt-get update && apt-get install -y --no-install-recommends libpq-dev libmariadb-dev \
    && rm -rf /var/lib/apt/lists/*
COPY native/ native/
COPY src/ src/
RUN ./scripts/blood check && ./scripts/blood test && ./scripts/blood build -o target/zoaholic

FROM debian:trixie-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates libcurl4t64 libsqlite3-0 libssl3t64 libpq5 libmariadb3 \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /app/data && chown 10001:10001 /app/data && chmod 700 /app/data
WORKDIR /app
ENV HOST=0.0.0.0 PORT=8000 DATA_DIR=/app/data STATIC_DIR=/app/static
COPY --from=compiler /app/target/zoaholic /app/zoaholic
COPY --from=console /app/static/ /app/static/
COPY --from=compiler /app/notices/ /app/licenses/Blood/
COPY --from=console /app/target/console-notices.txt /app/licenses/
COPY LICENSE /app/LICENSE
USER 10001:10001
EXPOSE 8000
ENTRYPOINT ["/app/zoaholic"]
