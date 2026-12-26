# Zoaholic

<p align="center">
  <img src="frontend/public/zoaholic.png" alt="Zoaholic Logo" width="200"/>
</p>

<p align="center">
  <strong>多方言（OpenAI / Claude / Gemini）大模型 API 网关 + 可视化管理控制台</strong>
</p>

<p align="center">
  <a href="./README.md">中文</a> | <a href="./README_EN.md">English</a>
</p>

## Blood 原生版

这个分支把网关后端重写为 [Blood](https://github.com/anomalyco/blood) 程序。一个 `zoaholic` 进程同时处理模型请求、渠道调度、管理接口和控制台静态资源。React 控制台保留原来的操作方式。默认 Docker 镜像不包含 Python 或 Node.js 运行时。

- OpenAI Chat、Responses、Claude Messages 和 Gemini 可双向转换。支持 JSON、SSE、工具调用、图片输入和 Responses WebSocket。
- 渠道支持模型别名、虚拟模型、按权重调度、失败重试和 Key 冷却。调用方可以配置分组、子密钥、BYOK、速率和额度。
- 控制台提供统计、日志、渠道测试、密钥管理和 10 个内置拦截器。日志保存用量与调度结果，不记录原始请求和响应正文。

### 首次运行

在本分支的仓库根目录执行以下命令。

```sh
docker compose up -d --build
curl -fsS http://127.0.0.1:8001/healthz
```

1. 打开 [初始化向导](http://127.0.0.1:8001/setup)，创建管理员并在登录页输入用户名、密码。首次设置完成前请只允许可信客户端访问。
2. 在「渠道配置」中填写上游地址、凭据和模型。在「密钥管理」中为应用创建仅能访问所需模型的 Key。
3. 将客户端的 OpenAI 兼容地址设为 `http://127.0.0.1:8001/v1`。在本机环境中设置 `ZOAHOLIC_KEY` 后，可用下面的命令查看该 Key 能访问的模型。

```sh
curl -fsS -H "Authorization: Bearer $ZOAHOLIC_KEY" http://127.0.0.1:8001/v1/models
```

Compose 只绑定宿主机回环地址，使用 `zoaholic-data` 命名卷。启动后以数据库为准。已有 Python 部署请先按[迁移与运维指南](docs/blood.md)导入到**新数据目录**，核对模型、权限和计费后再切换客户端。不要删除或覆盖旧数据卷。

### 从源码运行

需要 Clang 16+、Git、make、curl、tar 和 Node.js 24。macOS 15+ Apple Silicon 使用 Xcode Command Line Tools。Linux 的依赖见[构建说明](docs/blood.md#构建和验证)。`scripts/blood` 优先使用本机 Blood 0.0.23，也可以在 `target/` 下下载并校验编译器。

```sh
make all
./target/zoaholic
```

默认打开 [127.0.0.1:8000/setup](http://127.0.0.1:8000/setup)。已解压的原生发行包可直接在包内运行 `./zoaholic`。仅需后端时执行 `make backend`。

### 验证与兼容范围

```sh
make check test integration
(cd frontend && node --test test/*.test.mjs)
```

测试使用临时数据库和本机模拟上游。PostgreSQL、MariaDB 的额外测试需要 Docker。外部 OAuth 需自行注册客户端，第三方服务的实际可用性取决于账号与服务端协议。

Blood 版只开放虚拟配置文档 `api.json`，不加载 Python 热插件，不提供任意文件编辑、在线自更新、OAuth 凭据批量导出或实时 OAuth 配额查询。旧后端保留在仓库中，依赖这些功能的部署可单独用 `Dockerfile.python` 构建。两套后端请使用独立数据库。完整差异、环境变量和离线导入命令见[原生版指南](docs/blood.md)。

## 许可证

见 [LICENSE](LICENSE)。

## 🤝 致谢

- [uni-api](https://github.com/yym68686/uni-api) - 本项目的优秀上游基础

## 🛠️ 开发工具

本项目使用 [Lim Code](https://github.com/Lianues/Lim-Code) 进行开发。