# 零侵入多进程故障演练容器脚手架

本目录提供独立隔离的多进程容器演练模板（服务于多节点故障演练与持续写入交接验证），打包服务端 `anydbd`、命令行工具 `anydb` 与独立无状态压缩守护进程 `anydb-compactd`，通过只读挂载每节点 `--conf-dir`（`node.nt`、`pg.nt`、`s3.nt`、`obj.nt`、`compact.nt`）与独立命名卷运行，不触碰宿主机任何系统目录或常驻服务。

## 目录内容

- `Dockerfile.chaos`：多阶段源码构建镜像，编译 `anydbd`、`anydb` 与 `anydb-compactd` 并以非特权用户运行。
- `compose.yaml`：隔离编排模板，默认启动 3 个 `anydbd` 节点（`anydb-1` 至 `anydb-3`）与 1 个 `anydb-compactd` 实例（`compact-1`）；启用配置集 `five` 可扩展至 5 节点，启用配置集 `ha-compact` 可追加第二个压缩实例 `compact-2`。

## 准备只读配置目录

在独立临时目录下按节点准备配置文件（节点容器目录含 `node.nt`、`pg.nt`、`s3.nt`、`obj.nt`、`compact.nt`，压缩容器目录含 `node.nt` 与 `compact.nt`），例如：

```sh
export CHAOS_CONF_DIR=/tmp/anydb-chaos-conf
mkdir -p "$CHAOS_CONF_DIR"/{node1,node2,node3,compact1}
```

每个节点容器将通过动态宿主机端口映射暴露服务端口、管理端口与对象网关端口，避免固定端口冲突。

## 启动与端口查询

使用独立项目名启动三节点与单压缩集群：

```sh
docker compose -p anydb-chaos-1 -f docker/chaos/compose.yaml build
docker compose -p anydb-chaos-1 -f docker/chaos/compose.yaml up -d
docker compose -p anydb-chaos-1 -f docker/chaos/compose.yaml ps
docker compose -p anydb-chaos-1 -f docker/chaos/compose.yaml port anydb-1 5432
docker compose -p anydb-chaos-1 -f docker/chaos/compose.yaml port anydb-1 9010
docker compose -p anydb-chaos-1 -f docker/chaos/compose.yaml port anydb-1 9187
```

若需五节点与双压缩实例演练：

```sh
docker compose -p anydb-chaos-1 -f docker/chaos/compose.yaml --profile five --profile ha-compact up -d
```

## 故障注入示例

在隔离桥接网络中可执行暂停、强杀与断网演练：

```sh
docker compose -p anydb-chaos-1 -f docker/chaos/compose.yaml pause anydb-2
docker compose -p anydb-chaos-1 -f docker/chaos/compose.yaml unpause anydb-2
docker compose -p anydb-chaos-1 -f docker/chaos/compose.yaml kill -s SIGKILL anydb-3
docker compose -p anydb-chaos-1 -f docker/chaos/compose.yaml up -d anydb-3
docker network disconnect anydb-chaos-1_chaos-net anydb-chaos-1-compact-1-1
docker network connect anydb-chaos-1_chaos-net anydb-chaos-1-compact-1-1
```

## 彻底清理

演练结束后使用独立项目名连同命名卷一并回收，不遗留容器、网络或存储卷：

```sh
docker compose -p anydb-chaos-1 -f docker/chaos/compose.yaml --profile five --profile ha-compact down -v --remove-orphans
```
