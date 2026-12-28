# 本地启动与镜像发布

在仓库根目录运行 `./up.js anydb.dev`。首次启动会在缺少 `.env` 时生成随机密码，已有文件保持不变。用 `./down.js` 停止服务。只有启动成功才更新 `.pre`，下次可直接执行 `./up.js`。首次使用或缓存失效时必须提供目录名。

- `pg` 使用 `anydb/pg`，本机端口为 45432。空数据卷初始化时在 `anydb` 库执行 `CREATE EXTENSION IF NOT EXISTS anydb_pgext`。已有卷不会重新初始化，需按需在目标库手动执行该语句。
- `anydb` 使用 `anydb/anydb`，本机协议端口为 5432，管理端口为 9187，数据保存在 `data/anydb`。
- `anydb.dev` 只启动上述两个服务，本机端口分别为 55432 和 55433。对象文件保存在 `data/anydb.dev`，可用 `DEV_ANYDB_DATA` 指定绝对路径。两个项目的 PostgreSQL 数据卷相互隔离。
- `dev.js` 仍可单独启动旧版管理面板。`down.js --clean` 只删除所选项目的命名卷，保留宿主机绑定目录。

## 本地验证

```sh
bun test ci/ lib/
./ci/pgCheck.js
./smoke.js pg
./smoke.js anydb
./smoke.js
```

测试用随机端口、独立卷和临时目录，需先拉取或构建本机架构的镜像。可通过 `PG_IMAGE` 和 `ANYDB_IMAGE` 指定镜像。测试会检查扩展及空库安装，在容器重建后读取先前写入的数据。

## 发布

在 GitHub 组织中将 Actions 密钥 `DOCKERHUB_TOKEN` 授权给本仓库。登录名用仓库或组织变量 `DOCKERHUB_USERNAME` 设置。使用专用发布身份，仅授权读取和写入 `anydb/pg` 与 `anydb/anydb`，无需删除权限。可用变量 `DOCKERHUB_NAMESPACE` 覆盖默认组织 `anydb`。请勿在仓库中保存登录信息。

手动运行 `Docker Hub` 工作流可选两个镜像或其中之一。勾选 `export_only` 时，工作流只导出已测试的双架构归档，供有权限的本地 Docker 客户端发布。推送 `v*` 标签发布 AnyDB。构建使用各自编排文件中固定的上游提交，升级时需同时复核扩展特性和 `conf/release.json` 记录的依赖版本。切换 AnyDB 源码后会重新编译，避免复用其他版本的编译产物。

每周一独立执行日期更新和 PostgreSQL 稳定版检查。只有日期任务使用内置令牌 `GITHUB_TOKEN` 的仓库内容写权限，无需配置个人令牌。主分支保护可能阻止直接提交。日期更新不会触发发布。

版本检查排除预发布版和不支持的系列。两个平台均通过验证后才合并清单。PostgreSQL 的具体版本与 `latest` 必须指向同一份双架构清单。标签缺失、不同步或发布失败会在下次检查时重试。
