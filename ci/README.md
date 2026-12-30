# 本地启动、构建与镜像发布

在仓库根目录运行 `./up.js anydb.dev`。首次启动会在缺少 `.env` 时生成随机密码，已有文件保持不变。用 `./down.js` 停止服务。只有启动成功才更新 `.pre`，下次可直接执行 `./up.js`。首次使用或缓存失效时必须提供目录名。

- `pg` 使用 `anydb/pg`，本机端口为 45432。空数据卷初始化时在 `anydb` 库执行 `CREATE EXTENSION IF NOT EXISTS anydb_pgext`。已有卷不会重新初始化，需按需在目标库手动执行该语句。
- `anydb` 使用 `anydb/anydb`，本机 PostgreSQL、Valkey、S3 和管理端口依次为 5432、6379、9000 和 9187，数据保存在 `data/anydb`。
- `anydb.dev` 的项目名为 `anydb-pg-dev`，可与内核仓库的单机环境 `anydb-dev` 同时运行。AnyDB 数据保存在 `data/anydb.dev`，可用 `DEV_ANYDB_DATA` 指定绝对路径。原生 PostgreSQL 使用独立卷 `anydb-pg-dev_pg_data`。从旧项目迁移时，原卷 `anydb-dev_pg_data` 不会自动挂载或删除。
- `dev.js` 仍可单独启动旧版管理面板。`down.js --clean` 只删除所选项目的命名卷，保留宿主机绑定目录。

## 本地一键构建与缓存复用

仓库提供三个构建入口，共用 `lib/build/` 构建逻辑与持久化缓存，并直接把 `worker/workerd` 静态编译进单个 `anydbd` 二进制：

```sh
./build.pg.js       # 构建 anydb/pg:latest
./build.anydb.js    # 构建 anydb/anydb:latest（含 workerd）
./build.js          # 依次构建 pg 与 anydb，也可指定 ./build.js pg 或 ./build.js anydb
```

常用参数：`--no-smoke`（跳过冒烟测试）、`--no-clean`（保留旧容器与旧镜像）、`--no-pin`（不更新 compose 提交号）、`--rebuild-builder`（强制重建构建器镜像）、`--platform <p>`、`--context <name>`、`--pg-version <ver>`。

缓存目录默认位于 `~/.cache/anydb-docker`（可通过 `ANYDB_DOCKER_CACHE` 覆盖）：

- `cargo/`：Cargo registry 与 git 缓存。
- `target/`（可通过 `CARGO_TARGET_DIR` 覆盖）：按 `docker-linux-<arch>` 与 `docker-pg-linux-<arch>` 隔离子目录，避免与 macOS 宿主机编译产物混用。
- `bazel/disk-<arch>` 与 `bazel/repo`：Bazel 内容寻址磁盘缓存与依赖仓库缓存。
- 构建工作区本地使用命名卷 `anydb-builder-work-<kind>-<arch>`（容器内原生 Linux 文件系统，不修改宿主机 `../anydb`），GitHub Actions 中自动切换到 `RUNNER_TEMP` 目录。

镜像基于 Debian 13 glibc 运行（不使用 musl），通过以下方式控制体积：

- `anydb`：Bazel 开启 `opt`、`O3`、`-g0` 与 `--strip=always`；Cargo 链接启用 `lld`、`--gc-sections` 与 `--icf=safe`，并对产出二进制执行 `strip --strip-all --remove-section=.comment`。
- `pg`：对编译产出的 `.so` 扩展执行 `strip --strip-unneeded`，保留 PostgreSQL 导出符号。

构建并冒烟测试通过后，脚本默认执行两步：

1. 停止并删除本仓库编排中引用旧镜像的容器（不带 `-v`，保留 `data/anydb`、`data/anydb.dev` 与 `pg_data` 数据，不自动重启），并删除旧镜像 ID 与同仓库 `<none>` 悬空镜像。若外部项目容器仍在使用旧镜像，仅输出提示并跳过。
2. 将 `../anydb`（以及 `anydb` 对应的 `../anydb/worker/workerd`）当前 `HEAD` 提交写回 `anydb/compose.yaml` 或 `pg/compose.yaml`。推送本仓库前请确保对应上游仓库已推送该提交。

## 双库开发

在相邻目录检出 `../anydb` 及其 `worker/workerd` 源码，执行 `./up.js anydb.dev --build` 重新编译两个镜像并等待数据库就绪。脚本从工作目录复制 Git 跟踪的文件，包括尚未提交的修改。新文件需先执行 `git add`。可用 `ANYDB_SOURCE` 和 `WORKERD_SOURCE` 直接传入已整理的构建目录。直接执行 `./up.js anydb.dev` 可复用本机镜像。

| 服务 | 本机地址 | 端口变量 |
| --- | --- | --- |
| PostgreSQL | `127.0.0.1:55432` | `DEV_PG_PORT` |
| AnyDB 的 PostgreSQL 接口 | `127.0.0.1:55433` | `DEV_ANYDB_PORT` |
| AnyDB 的 Valkey 接口 | `127.0.0.1:56379` | `DEV_ANYDB_VALKEY_PORT` |
| AnyDB 的 S3 接口 | `http://127.0.0.1:59000` | `DEV_ANYDB_S3_PORT` |
| AnyDB 健康检查及指标 | `http://127.0.0.1:59187` | `DEV_ANYDB_ADMIN_PORT` |

两个数据库的库名都是 `anydb`。原生 PostgreSQL 用户为 `postgres`，密码取自 `.env` 的 `POSTGRES_PASSWORD`，留空时沿用 `ANYDB_POSTGRESQL_PASSWORD`。AnyDB 用户为 `anydb`。S3 默认开启，访问需要签名，匿名请求返回 403。管理端口提供 `/livez`、`/healthz` 和 `/metrics`，网页控制台由 `dev.js` 另行启动。

## 本地验证

```sh
bun test ci/ lib/
./ci/pgCheck.js
./smoke.js pg
./smoke.js anydb
./smoke.js
```

测试用随机端口、独立卷和临时目录，需先拉取或构建本机架构的镜像。可通过 `PG_IMAGE` 和 `ANYDB_IMAGE` 指定镜像。测试会检查扩展及空库安装、管理接口和 S3 匿名请求被拒绝的行为，在容器重建后读取先前写入的数据。

## 发布与 Docker Hub 首页同步

在 GitHub 组织中将 Actions 密钥 `DOCKERHUB_TOKEN` 授权给本仓库，登录名通过变量 `DOCKERHUB_USERNAME` 设置，可用变量 `DOCKERHUB_NAMESPACE` 覆盖默认组织 `anydb`。请勿在仓库中保存登录信息。

GitHub Actions 工作流 `Docker Hub` 复用同一套 `lib/build/` 构建器与 `actions/cache` 分层缓存：

- `pg` 与 `anydb` 缓存完全隔离，通过 `ci/source.js` 输出上游提交号作为键。
- Cargo 仅缓存压缩索引与包（`registry/index`、`registry/cache`、`git/db`）以及 `target/`。
- `anydb` 的 `bazel/disk-<arch>` 仅按 `workerd` 提交号与 `anydb/Dockerfile.builder` 精确命中，避免跨版本滚雪球膨胀；`bazel/repo/content_addressable` 仅缓存下载归档（跳过膨胀的 `contents/`）并支持前缀回退。
- 构建器镜像启用 BuildKit `type=gha` 缓存，并在构建后通过 `chown` 修复目录归属以确保缓存保存成功。

构建并验证 `linux/amd64` 与 `linux/arm64` 双架构镜像后，合并清单并自动通过 `ci/dockerHubReadme.js` 将 `anydb/README.md` 与 `pg/README.md` 同步到 Docker Hub 仓库首页与简介（包含目录挂载、运行用户、环境变量与密码配置）。也可在本机配置凭据后单独运行：

```sh
DOCKERHUB_USERNAME=xxx DOCKERHUB_TOKEN=xxx ./ci/dockerHubReadme.js anydb
DOCKERHUB_USERNAME=xxx DOCKERHUB_TOKEN=xxx ./ci/dockerHubReadme.js pg
```

手动运行 `Docker Hub` 工作流可选两个镜像或其中之一。勾选 `export_only` 时，工作流只导出已测试的双架构归档，供有权限的本地 Docker 客户端发布。推送 `v*` 标签发布 AnyDB。

每周一独立执行日期更新和 PostgreSQL 稳定版检查。只有日期任务使用内置令牌 `GITHUB_TOKEN` 的仓库内容写权限，无需配置个人令牌。版本检查排除预发布版和不支持的系列，两个平台均通过验证后才合并清单。
