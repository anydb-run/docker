# 本地启动与镜像发布

在仓库根目录运行 `./up.js anydb.dev`。首次启动会在缺少 `.env` 时生成随机密码，已有文件保持不变。用 `./down.js` 停止服务。只有启动成功才更新 `.pre`，下次可直接执行 `./up.js`。首次使用或缓存失效时必须提供目录名。

- `pg` 使用 `anydb/pg`，本机端口为 45432。空数据卷初始化时在 `anydb` 库执行 `CREATE EXTENSION IF NOT EXISTS anydb_pgext`。已有卷不会重新初始化，需按需在目标库手动执行该语句。
- `anydb` 使用 `anydb/anydb`，本机 PostgreSQL、S3 和管理端口依次为 5432、9000 和 9187，数据保存在 `data/anydb`。
- `anydb.dev` 的项目名为 `anydb-pg-dev`，可与内核仓库的单机环境 `anydb-dev` 同时运行。AnyDB 数据保存在 `data/anydb.dev`，可用 `DEV_ANYDB_DATA` 指定绝对路径。原生 PostgreSQL 使用独立卷 `anydb-pg-dev_pg_data`。从旧项目迁移时，原卷 `anydb-dev_pg_data` 不会自动挂载或删除。
- `dev.js` 仍可单独启动旧版管理面板。`down.js --clean` 只删除所选项目的命名卷，保留宿主机绑定目录。

## 双库开发

在相邻目录检出 `../anydb` 及其 `worker/workerd` 源码，执行 `./up.js anydb.dev --build` 重新编译两个镜像并等待数据库就绪。脚本从工作目录复制 Git 跟踪的文件，包括尚未提交的修改。新文件需先执行 `git add`。可用 `ANYDB_SOURCE` 和 `WORKERD_SOURCE` 直接传入已整理的构建目录，后一项指向 workerd 的 `anydb/rs`。直接执行 `./up.js anydb.dev` 可复用本机镜像。

| 服务 | 本机地址 | 端口变量 |
| --- | --- | --- |
| PostgreSQL | `127.0.0.1:55432` | `DEV_PG_PORT` |
| AnyDB 的 PostgreSQL 接口 | `127.0.0.1:55433` | `DEV_ANYDB_PORT` |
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

## 发布

在 GitHub 组织中将 Actions 密钥 `DOCKERHUB_TOKEN` 授权给本仓库。登录名用仓库或组织变量 `DOCKERHUB_USERNAME` 设置。使用专用发布身份，仅授权读取和写入 `anydb/pg` 与 `anydb/anydb`，无需删除权限。可用变量 `DOCKERHUB_NAMESPACE` 覆盖默认组织 `anydb`。请勿在仓库中保存登录信息。

手动运行 `Docker Hub` 工作流可选两个镜像或其中之一。勾选 `export_only` 时，工作流只导出已测试的双架构归档，供有权限的本地 Docker 客户端发布。推送 `v*` 标签发布 AnyDB。构建使用各自编排文件中固定的上游提交，升级时需同时复核扩展特性和 `conf/release.json` 记录的依赖版本。切换 AnyDB 源码后会重新编译，避免复用其他版本的编译产物。

每周一独立执行日期更新和 PostgreSQL 稳定版检查。只有日期任务使用内置令牌 `GITHUB_TOKEN` 的仓库内容写权限，无需配置个人令牌。主分支保护可能阻止直接提交。日期更新不会触发发布。

版本检查排除预发布版和不支持的系列。两个平台均通过验证后才合并清单。PostgreSQL 的具体版本与 `latest` 必须指向同一份双架构清单。标签缺失、不同步或发布失败会在下次检查时重试。
