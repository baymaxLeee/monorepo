# 当前决策：数据、部署与观测

状态：当前。配置文件与部署脚本是运行事实源，本文件维护不可从枚举看出的约束。

## 数据与启动

业务服务各自拥有 PostgreSQL database/role，禁止使用 Workflow bootstrap 超级用户
运行应用。Knowledge 使用 pgvector；Workflow 使用独立 Postgres World，官方 setup
在 Tools 接流量前完成，业务库与执行库保持不同所有权。

[Tools 切换](durable-execution.md#部署与切换)要求独立任务库、应用账号与 World 部署权限。先停旧受理，核对已付费任务、外部 ID 与未完成清理。只允许一个任务执行者接流量。Runtime 不加载 World 凭据。Kubernetes 与 Single-VPS 对应同一服务图、探针和工作负载授权。

[Chat 评分迁移](../../apps/backend/services/chat/migrations/v1.0.0/v1.0.0.12.up.sql)前停止旧写入和发布进程。迁移将历史设备评分和待发布事件移出在线表，云端事件保持原标识。停机切换后只启动新服务。开发环境同样要排空任务、停止旧进程，执行 `just up` 初始化 World 并应用服务迁移，再用 `just app` 拉起完整开发栈和桌面端。已运行 `just dev` 时两者不能同时启动。

本地与部署数据库都保存历史数据。schema 和小规模数据转换采用不可变、按版本排序的
SQL；复杂事务内数据转换使用编译注册的 Go 函数。发布版本目录聚合连续步骤，每步拥有 UP/DOWN，
Goose 事务 API 执行计划，项目适配层保留既有历史和逐版本 checksum，并在数据库锁下
将 SQL / Go 数据变更与版本记录一起提交。
每发布 `checksums.yaml` 的 steps 清单 在连接数据库前校验文件集合和内容；数据库来源记录独立
校验已执行版本，重生成清单不能覆盖执行历史。文件校验不替代数据库结构漂移检测。
旧三段版本经 checksum 验证后映射到对应 step 0，保留历史行，新记录使用四段步骤 ID；
已有 `v1.0.0` 库接入历史，不重建业务表。失败回滚，重复执行验证
后跳过，禁止静默修复历史或用 reset 代替升级。

Storage 的 PostgreSQL database/role 与服务同名为 `storage`。字节卷使用 K8s
`storage-data` PVC 或 Single-VPS `storage_data` named volume。部署和迁移入口只接受这些
当前 identity，不探测、重命名或接管任何旧服务、数据库、role 或 volume 名称；所需数据
切换由操作者在部署前完成，缺少当前 identity 时失败闭合。

应用回退优先保留兼容的新 schema；结构或数据撤销使用经过验证的向前修复或备份恢复，
显式 DOWN 仅执行经过验证的逆向 SQL / Go 函数，缺失逆向脚本或数据保护条件不满足即失败；
审计记录保留已执行 UP/DOWN 的 checksum，不能用降级抹除历史。VPS 的迁移镜像可独立固定版本，避免回退应用时误用
旧迁移器。大规模回填由数据所属服务实现可重入批处理，不占用发布 DDL 长事务。
具体协议、恢复边界及验证入口见 [数据库迁移规范](../开发规范/database-migrations.md)。

Admin、Canvas、Chat、Knowledge、Runtime、Storage、Tools 的 v1 重构以 `v1.0.0.0` 建立基线。此后按服务追加步骤，部署以该服务版本目录中的 `checksums.yaml` 为准。例如 [Chat](../../apps/backend/services/chat/migrations/v1.0.0/checksums.yaml) 已追加评价和会话数据变更，[Runtime](../../apps/backend/services/runtime/migrations/v1.0.0/checksums.yaml) 已追加历史生成任务归档。

## 部署与密钥

本地 Compose、Single-VPS 与 K8s 保持相同 service binding 和身份语义。
`livez` 表示进程存活，`readyz` 检查依赖，不能让数据库抖动触发 liveness 重启。
部署先做数据库与 World 初始化，再启动服务；正式发布使用通过验证的源码 SHA。

VPS 将运行参数、生成后持久保存的内部密钥、SOPS/age 管理的运维密钥组合成
运行环境。已有数据卷但持久密钥文件丢失时 fail closed，不能生成新密码冒充恢复。
AES-256-GCM/签名等稳定密钥的轮换需要明确恢复或重加密策略；CI 不输出应用明文密钥。
K8s 注入相应 Secret，保留同等身份和签名稳定性。

Asset bytes 使用单 writer 持久卷与应用数据库一致备份；卷权限、初始化和
非 root 运行要同时验证。不要把临时工作目录或模型 sandbox 当作 durable storage。

## 观测

原生日志库输出结构化 JSON；日志关联与跨服务 trace 统一使用 W3C `traceparent`。
各 runtime 已有 OTel 接入，Collector/ClickHouse 是观测基础设施。
产品自己的 agent run/step/tool 记录与平台 trace 不互相替代。

根 `just up` 启动包括 observability 的本地基础设施，`just up-core` 只启动核心
依赖。保留和内存策略以部署配置为准；不复制旧文档的 TTL/资源数字作为新规则。
不默认采集完整 prompt/response 或逐 token SSE 明细。

## 取舍与验证

共享 Postgres 实例降低运维成本，但数据库/role 和服务所有权仍隔离。事务化升级
保留数据并简化失败恢复，代价是不能直接执行非事务 DDL 或长时间回填；这些变化
需要专门的分阶段方案，不能借助修改基线绕过。

入口：[root justfile](../../justfile)、[db migrate](../../scripts/db-migrate.sh)、
[VPS](../../infra/single-vps/README.md)、[K8s](../../infra/k8s/overlays/prod/README.md)、
[logging contract](../../schemas/observability/logging.md)。
结构变化验证 install/up/dev/build/sync/lint 受影响路径及部署渲染；真正的恢复、
凭据、权限与 trace 链路需要集成证据，配置存在不代表运行成功。
