# Blood 网关运维与迁移

本文对应 `blood-rewrite` 分支的原生服务。仓库中关于 FastAPI、Python 插件和旧存储结构的其他文档供旧部署参考。

## 先选择运行方式

| 场景 | 操作 | 默认访问地址 |
| --- | --- | --- |
| 本地 Docker | 在仓库根目录运行 `docker compose up -d --build` | `http://127.0.0.1:8001/setup` |
| 已解压原生包 | 进入包含 `static/` 的目录，执行 `./zoaholic` | `http://127.0.0.1:8000/setup` |
| 源码构建 | `make all`，再执行 `./target/zoaholic` | `http://127.0.0.1:8000/setup` |
| 仅使用 API | `make backend`，准备配置后再手动启动进程 | 端口同源码构建 |

先在受控网络内完成首次设置。全新实例允许第一个客户端创建管理员。访问 `/setup` 创建用户名和密码，再到 `/login` 登录。「渠道配置」中的凭据用于上游请求，「密钥管理」中的 Key 供客户端调用网关。请为应用单独创建权限受限的 Key。

`GET /healthz` 或 `GET /-/health` 检查进程。`GET /readyz` 还报告存储与初始化情况，未初始化时返回 HTTP 200 和 `status=degraded`、`needs_setup=true`。只有 `status=ok` 时才应接入生产流量。持久化故障会使就绪检查返回 503。检查数据库权限、连通性、同库进程和磁盘空间后再重启。

### 网络边界

服务监听 HTTP。远程访问请由反向代理终止 TLS，同时转发 WebSocket Upgrade、关闭 SSE 响应缓冲，并使代理等待时间长于上游超时。只信任实际代理网段。网关默认忽略客户端自报的转发地址，按 `TRUSTED_PROXY_CIDRS` 从右向左识别客户端。

Compose 把宿主机 `127.0.0.1:8001` 转发到容器端口 8000。容器使用 UID/GID 10001、只读根文件系统和 `/app/data` 命名卷。如使用自定义挂载，请确保目录仅对运行账号可写。`docker compose down` 会保留命名卷。另起测试实例时使用不同数据目录、数据库和端口。

## 迁移与恢复

**先备份，再导入。** 所有离线命令都在同一套环境变量下运行。除 `--check-config`、`--help` 和 `--version` 外，先停止使用目标数据库的 Blood 进程。迁移过程中请保留原始数据库及其 WAL 文件，或使用一致性备份。不要将原始库设成新实例的 `DB_PATH`。

### 从旧 SQLite 导入

以下示例从仓库根目录运行。使用独立目录并限制文件权限。执行前确认未设置指向其他服务的 `DATABASE_URL`、`SQLALCHEMY_DATABASE_URL` 或 `DB_TYPE`。

```sh
umask 077
export DATA_DIR="$PWD/data/blood"
./target/zoaholic --import-legacy /path/to/legacy.db
./target/zoaholic
```

- 仅允许空目标。以只读方式导入 `admin_user` 中的管理员、密码哈希和会话签名密钥，以及 `app_config` 中的 JSON 或 YAML 配置。若两处同时存在配置，旧库中的配置优先于首次启动的环境变量和本地文件。
- 旧库只保存管理员时，可在导入前设置 `API_YAML_PATH` 指向原来的配置。旧库缺少管理员时，已有配置需要一枚显式带 `role: admin` 的 Key 来完成初始化。普通 Key 无法恢复管理员。
- 历史日志、旧调度计数和独立 OAuth 账号不会被导入。请重新导入授权记录，并在切换前核对原额度、预算与当期用量。旧库不可用时，可以从旧部署导出配置后执行下一节的文件导入。
- 回退时停止新进程，切回保留的旧服务和原数据库。需要动态 Python 插件等旧版能力时，可用 `docker build -f Dockerfile.python -t zoaholic-python .` 单独构建。

### 从配置文件导入

可用下列结构验证格式。`.invalid` 地址仅作为示例。请在专用私有文件中换成自己的上游地址和独立生成的 Key，避免把配置加入 Git。示例中渠道模型左边为供应商名称，右边为对外别名。

```yaml
providers:
  - provider: primary
    engine: openai
    base_url: https://provider.invalid/v1
    api: ["replace-with-upstream-key"]
    model:
      - upstream-model: demo
api_keys:
  - api: "replace-with-bootstrap-key"
    role: admin
    model: [all]
  - api: "replace-with-client-key"
    model: [demo]
preferences:
  SCHEDULING_ALGORITHM: round_robin
  AUTO_RETRY: true
```

```sh
umask 077
export DATA_DIR="$PWD/data/blood"
./target/zoaholic --check-config /path/to/api.yaml
./target/zoaholic --import-config /path/to/api.yaml
./target/zoaholic --export-config "$DATA_DIR/api.current.json"
./target/zoaholic
```

`--check-config` 只解析和验证配置，不连接上游。`--import-config` 显式替换配置，保留已存在的管理员。首次启动的新库依次检查 `CONFIG_YAML`、`CONFIG_YAML_BASE64`、`API_YAML_PATH`、工作目录的 `api.yaml` 和 `DATA_DIR/api.yaml`。配置的原文和展开内容各限 16 MiB。已有数据库不会在启动时重新导入文件。

数据库保留上一份不同的配置。`--export-config NEW_FILE` 和 `--export-previous NEW_FILE` 只写新文件，使用格式化 JSON。回退前先导出当前值，再将上一份导出至另一个新文件，检查后用 `--import-config` 重新导入。可选 `SYNC_CONFIG_TO_FILE=1` 会在控制台配置成功提交后同步到配置路径，覆盖原文件格式和注释。数据库仍是权威副本。

**导出文件包含上游和客户端 Key。** 导出的配置不含独立存储的管理员哈希、会话密钥或 OAuth 账号，不能替代数据库备份。应用不为库中 Key 和 OAuth 令牌提供额外的静态加密。请限制数据库权限并保护备份。

## 配置项

| 环境变量 | 默认值 | 作用 |
| --- | --- | --- |
| `HOST`、`PORT` | `127.0.0.1`、`8000` | IP 地址和端口。Docker 镜像内部默认 `0.0.0.0`，`PORT=0` 可临时分配端口 |
| `DATA_DIR`、`DB_PATH` | `data`、`data/zoaholic.db` | SQLite 数据目录和文件名。未指定文件名时相对 `DATA_DIR` |
| `STATIC_DIR` | `static` | 编译后的控制台目录 |
| `JWT_SECRET` | 自动生成并持久化 | 可覆盖会话签名密钥。更换后已有会话需重新登录 |
| `CORS_ORIGINS` | 空 | 逗号分隔的跨域来源，需包含协议和端口 |
| `TRUSTED_PROXY_CIDRS` | 空 | 逗号分隔的受信任代理 IP 或 CIDR |
| `ALLOW_PRIVATE_UPSTREAMS` | 关闭 | 允许交互式渠道探测访问私网和显式代理，允许上游 WS 测试使用回环 HTTP。普通已配置渠道可访问其配置的内网服务 |
| `MAX_CONNECTIONS` | 256 | 并发客户端连接上限，范围 1 到 1024 |
| `MAX_REQUEST_BYTES`、`MAX_RESPONSE_BYTES` | 33554432、67108864 | 单次请求和上游响应总字节限制，流式响应同样计入 |
| `WS_MAX_FRAME_BYTES` | 10485760 | WebSocket 帧的字节限制 |
| `TIMEOUT`、`STREAM_HEADER_TIMEOUT`、`KEEPALIVE_INTERVAL` | 600、60、15 | 单位为秒，允许通过渠道或全局偏好细化 |
| `LOG_RETENTION_ROWS` | 10000 | 每次记录后保留最近的行数，最高 100000。设为 0 不再写新日志，已有行仍需单独清理 |

日志默认仅含元数据、模型、Key 标识与用量。行数上限始终生效。启用 `log_retention_mode: auto_delete` 后还会按 `log_retention_days`（1 到 3650，默认 30）和 `log_retention_run_at`（默认 `03:00`）定时清理。`log_retention_timezone` 为空或 `UTC` 时按 UTC，另可指定 `+08:00` 等固定时差，范围 ±14 小时。旧配置中使用 IANA 地区名的请先在控制台更改，未识别的时区不会执行删除。启动时错过计划时间超过十分钟会等到下一次执行。

### 数据库

- 默认 SQLite 使用 WAL 和单写入者锁。请将文件放在持久、本地、支持文件锁的存储上。
- Linux 镜像支持 `DATABASE_URL` 指向 `postgresql://`、`mysql://` 或 `mariadb://`。若仍在使用 `SQLALCHEMY_DATABASE_URL`，可作为备选。PostgreSQL 使用 libpq，MySQL 兼容服务使用 MariaDB Connector/C。启用证书校验并按驱动要求配置 TLS。驱动不可用、连接失败或写锁冲突会阻止启动。macOS 预编译包只承诺 SQLite 和 D1 适配器。
- Cloudflare D1 设置 `DB_TYPE=d1`、`D1_ACCOUNT_ID`、`D1_DATABASE_ID` 与 `D1_API_TOKEN`。`D1_TIMEOUT_SECONDS` 默认 30。`D1_API_BASE_URL` 默认使用官方 HTTPS API，回环模拟服务可以指定 `http://127.0.0.1` 加显式端口。使用 [D1 批量查询](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/query/) 和修订号检测冲突，单份状态文档最多 1,990,000 字节，需留意 [D1 限制](https://developers.cloudflare.com/d1/platform/limits/)。
- 每个数据库只运行一个网关写入进程。表为 `zh_state` 和 `zh_requests`，D1 另有 `zh_revision`。网关异步转发上游请求，数据库操作为同步操作。高延迟数据库会影响请求，统计页也会读取保留的日志。按实际负载选择存储和保留行数。

## 客户端和渠道

使用 `Authorization: Bearer`、`x-api-key` 或 Gemini 的 `x-goog-api-key` 发送客户端 Key。使用上面的模型别名或替换成控制台中的实际名称。

```sh
base=http://127.0.0.1:8000
curl -fsS -H "Authorization: Bearer $ZOAHOLIC_KEY" "$base/v1/models"
curl -N -H "Authorization: Bearer $ZOAHOLIC_KEY" -H 'Content-Type: application/json' \
  -d '{"model":"demo","messages":[{"role":"user","content":"你好"}],"stream":true}' \
  "$base/v1/chat/completions"
```

| 接口 | 处理方式 |
| --- | --- |
| `POST /v1/chat/completions`、`/v1/responses`、`/v1/messages`、`/v1beta/models/{model}:generateContent` 和 `:streamGenerateContent` | 在四种方言之间转换 JSON、SSE、工具调用和使用量。支持强制流式与非流式 |
| `GET /v1/responses`，携带 WebSocket Upgrade | 接收 `response.create`，按顺序处理同一连接的多轮请求。每轮重新校验调用权限 |
| `POST /v1/messages/*` 和 `/v1/responses/*` | 在兼容渠道上保留原生子路径，例如 `count_tokens`、`input_tokens` |
| `POST /v1/embeddings`、`/v1/moderations`、`/v1/images/generations`、`/v1/images/edits`、`/v1/audio/*` | 兼容渠道转发，支持二进制音频、转录、翻译、图片编辑上传。还支持 FAL 与 Grok 队列轮询 |
| `GET /v1/models` 和 `/v1beta/models` | 按调用权限列出可用的对外模型 |

- `openai-responses` 和 `codex` 渠道可通过 `preferences.websocket: true` 开启上游流式 WebSocket。上游确认前允许回退 HTTP。响应已开始后不会把已经输出的内容再发一遍。
- 携带 `previous_response_id` 或 `conversation` 时只选择 Responses 渠道。网关不保存完整对话。请让同一会话使用识别该上下文的上游账号。其他跨协议请求应携带完整历史。供应商私有扩展仅在能无损表示时保留。
- 速率窗口位于进程内。固定周期和永久配额使用稳定的调用方 ID 与上游 Key 指纹记账。临时停用与删除的含义不同。重命名时应保留 Key ID，删除和替换相应凭据会清理其计数。
- 渠道代理支持 HTTP、HTTPS、SOCKS4、SOCKS4a、SOCKS5 和 SOCKS5h。显式代理优先于系统 `NO_PROXY`。交互式测试经代理访问时，目标解析由代理处理，因此需要显式允许私网上游。OAuth 账号绑定到对应供应商的地址。

### OAuth

在控制台导入账号时使用授权获得的访问令牌或刷新令牌。账号与渠道绑定，只有相应引擎可以使用。显式固定令牌可使用 `static:` 前缀，或在适用的渠道上配置 `auth_mode: api_key`。迁移旧配置时请先确认占位 ID 和真实令牌的区别。

`OAUTH_<ENGINE>_CLIENT_ID` 启用对应的客户端，必要时再提供 `_CLIENT_SECRET`。`<ENGINE>` 支持 `CODEX`、`CLAUDE_CODE`、`GEMINI_CLI`、`ANTIGRAVITY` 和 `GROK`。使用浏览器授权需添加已注册的 `_REDIRECT_URI`。服务使用一次性状态和 PKCE，操作员手动回填授权码或完整回调地址，不需要在公网开放网关回调。自动刷新需要匹配的客户端设置和刷新令牌。账号导入、授权及刷新请先在测试账号上验证供应商实际支持的流程。

## 构建和验证

在 macOS 15+ Apple Silicon、Linux x86-64-v3 或 Linux arm64 上准备 Git、Clang 16+、make、curl、tar 和 Node.js 24。在 Ubuntu 24.04 上按下列方式安装系统依赖。

```sh
sudo apt-get update
sudo apt-get install -y make clang git curl ca-certificates libcurl4-openssl-dev libsqlite3-dev libssl-dev libpq-dev libmariadb-dev
```

`scripts/blood` 使用固定的 0.0.23 版本，先检查 `BLOOD` 路径或 PATH，缺少编译器时下载对应的归档并验证 SHA-256。`package.lock` 固定直接和传递依赖。首轮构建需访问 GitHub 和 npm。`BLOOD_CPU=generic` 可用于构建可移植二进制。使用原生发行包时无需安装编译器或 Node.js，Linux 需提供对应的 libcurl、SQLite、OpenSSL 和所选数据库的系统库。

```sh
make all check test
(cd frontend && node --test test/*.test.mjs)
make integration
./scripts/blood test --release --engine native --asan
./scripts/blood test --release --engine native --guard
```

`tests/run-http.sh` 通过临时目录和本机回环服务测试真实二进制。可通过 `ZOAHOLIC_BIN` 指定另一份编译产物。测试覆盖首次设置和恢复、64 种协议与流模式组合、并发、失败重试、上下游 WebSocket、媒体队列、D1 接口模拟、旧 SQLite 迁移和持久化。没有真实供应商账号、云数据库或生产数据参与。

```sh
docker build -t zoaholic-blood:test .
docker build -f tests/docker/Dockerfile.http -t zoaholic-blood:http .
docker run --rm --network none --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges zoaholic-blood:http
./tests/docker/databases.sh zoaholic-blood:test
```

数据库测试使用临时 PostgreSQL 和 MariaDB 容器，不发布宿主机端口。镜像测试把 Node.js 加入测试层，在隔离网络内运行与本机构建相同的测试套件。

### 实现范围

- `src/main.blood`、`server.blood`、`dispatch.blood` 和 `transfer.blood` 负责启动、连接循环、权限与传输。`src/routing/`、`src/dialect/`、`src/ws/`、`src/admin/`、`src/oauth/` 和 `src/store/` 分别处理策略、协议、WebSocket、控制台、账号和存储。`native/` 封装 libcurl、系统密码学和数据库驱动。`frontend/` 构建到 `static/`。
- 内置拦截器能在控制台启停。动态加载 Python 插件、任意服务器文件管理、原始请求跟踪、自动更新、OAuth 服务账号私钥导入、批量凭据导出和实时 OAuth 供应商额度查询未移植。工作区只提供 `api.json`。存量部署应按这些差异验证后再切换。
- 发行包包含项目许可证、依赖声明和当前 Git 提交的源码。源码构建完成后运行 `./scripts/package-native.sh zoaholic-local`。使用系统中的编译器时，`BLOOD_ROOT` 应指向对应的官方解压目录。
