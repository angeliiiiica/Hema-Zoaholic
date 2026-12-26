# Zoaholic

<p align="center">
  <img src="frontend/public/zoaholic.png" alt="Zoaholic Logo" width="200"/>
</p>

<p align="center">
  <strong>Multi‑dialect (OpenAI / Claude / Gemini) LLM API Gateway + Web Admin Console</strong>
</p>

<p align="center">
  <a href="./README.md">中文</a> | <a href="./README_EN.md">English</a>
</p>

## Native Blood gateway

This branch runs a [Blood](https://github.com/anomalyco/blood) backend. One `zoaholic` process serves the gateway, administration APIs and the built React console. The default container runs without Python or Node.js.

- Translate bidirectionally between OpenAI Chat, Responses, Claude Messages and Gemini. Serve JSON, SSE, tool calls, image inputs and Responses WebSockets.
- Route by aliases, virtual models, priority and weights. Control retries, cooldowns, key hierarchies, BYOK, groups, rate limits and quotas.
- Manage channels, test models, inspect usage and configure ten compiled interceptors in the console. Request logs contain usage and routing metadata. Payloads and raw response bodies are omitted.

### Start with Docker

Run these commands in the root of this checkout.

```sh
docker compose up -d --build
curl -fsS http://127.0.0.1:8001/healthz
```

1. Open [setup](http://127.0.0.1:8001/setup) and create an administrator. Keep the endpoint private until setup is complete. Sign in with your username and password.
2. Add a provider, credential and model in the console. Create a separate client key with access to the required models.
3. Set your OpenAI-compatible base URL to `http://127.0.0.1:8001/v1`. After setting `ZOAHOLIC_KEY` in your environment, check the visible models.

```sh
curl -fsS -H "Authorization: Bearer $ZOAHOLIC_KEY" http://127.0.0.1:8001/v1/models
```

Compose binds to loopback and stores state in the `zoaholic-data` named volume. Use a TLS reverse proxy for remote access. Enable server-sent events and WebSocket upgrades on the proxy.

### Build and test

Use Clang 16+, Git, make, curl, tar and Node.js 24. On macOS 15+ arm64 install the Xcode Command Line Tools. On Ubuntu 24.04 install `clang libcurl4-openssl-dev libsqlite3-dev libssl-dev libpq-dev libmariadb-dev`. The wrapper selects Blood 0.0.23 or verifies a local download under `target/`. Set `BLOOD` to the absolute path of an existing compiler to use it explicitly.

```sh
make all
make check test integration
(cd frontend && node --test test/*.test.mjs)
./target/zoaholic
```

Open [setup on port 8000](http://127.0.0.1:8000/setup). An extracted native distribution runs with `./zoaholic` in its own directory. Use `make backend` for API-only builds. The integration suites use loopback, isolated credentials and synthetic upstreams. To verify database support, build `docker build -t zoaholic-blood:test .` and run `./tests/docker/databases.sh`.

### Migration and boundaries

Back up the old deployment first. Stop the new gateway before running any import. For an old SQLite database, run `DATA_DIR=data-blood ./target/zoaholic --import-legacy path/to/old.db` once, then start the server with the same `DATA_DIR`. The importer reads the administrator and stored configuration. For file-based setups also set `API_YAML_PATH` to the original configuration if the database has no config. A seeded configuration without a console account requires an explicit `role: admin` key at setup. Prior logs and OAuth records are not imported. Keep the original database intact until you have checked routing, access and quota behavior.

State defaults to SQLite. PostgreSQL and MySQL-compatible servers use `DATABASE_URL` in the Linux image. Cloudflare D1 uses `DB_TYPE=d1`, `D1_ACCOUNT_ID`, `D1_DATABASE_ID` and `D1_API_TOKEN`. Run a single writer per database. Protect database backups and config exports as credentials. See the [operations and migration guide in Chinese](docs/blood.md) for limits, flags and recovery steps.

The workspace exposes the virtual `api.json` configuration. Dynamic Python plugins, arbitrary file editing, in-place updates, service-account private key imports, bulk OAuth exports and live OAuth quotas remain outside the native runtime. Browser OAuth requires your own client registration and a manual callback. The previous server remains available via `Dockerfile.python` for deployments that need it. Use separate data stores for the two servers.

## Credits

- Upstream project: [uni-api](https://github.com/yym68686/uni-api)

## License

See [LICENSE](LICENSE).
