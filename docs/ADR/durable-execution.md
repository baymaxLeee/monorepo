# 搜索与媒体任务

[Tools](../微服务/tools.md) 为两条路径提供搜索和生成能力。复用 TypeScript 搜索实现与 Nitro、Workflow 调度器。这样设备无需持有供应商凭据，云端 Runtime 无需加载 Workflow 或接收本地请求。代价是独立的服务、数据库、部署身份和就绪检查。

## 执行边界

| 事实 | 所有者 | 故障时的依据 |
| --- | --- | --- |
| 授权、工具 Call、文件发布与最终结果 | 发起操作的本机或云端宿主 | 当前 Session 的 journal、操作引用与工作区 |
| 网络搜索 | Tools | 按[搜索策略](../../apps/backend/services/tools/src/application/web-search.ts)依次请求已配置的供应商，总计 40 秒，每家最多 20 秒。调用方取消即停止，不创建生成任务 |
| 图片和视频生成 | Tools | 独立任务表、输入快照、外部任务 ID 与待清理状态 |
| 步骤调度及恢复 | Tools 内的 Workflow | 独立 PostgreSQL World，只用于引擎恢复 |
| 模型授权、外部凭据和请求计量 | AI Gateway | 当前授权、调用记录与模型绑定 |
| 上传与素材交付 | Storage | 上传意图、精确 revision 和限时签名 |

[共享客户端](../../packages/platform-client/src/tools.ts)以服务相对路径提交搜索、引用上传计划、生成与取消。[本机宿主](../../packages/runtime-local/src/host-runtime.ts)添加网关前缀并按白名单发送。[云端适配器](../../apps/backend/services/runtime/src/infrastructure/clients/tools.ts)直接使用 Tools 内网地址和工具授权。`gateway` 与 `runtime` 按各自工作负载身份进入[认证中间件](../../apps/backend/services/tools/src/api/http/middleware/worker-auth.ts)。前者提供核验后的作用域，后者提供由 AI Gateway 加密签发的短期工具授权。Tools 不读取 Chat、Runtime 或设备数据库，不控制沙箱，也不能替任一宿主发起 Turn。普通文件操作、审批、Canvas 作业及 Knowledge ingest 各自独立。

## 媒体生成

```mermaid
sequenceDiagram
    participant H as 本机或云端宿主
    participant T as Tools
    participant S as Storage
    participant A as AI Gateway
    opt 有参考素材
        H->>T: 操作引用、素材槽位及摘要
        T->>S: 创建本服务的上传意图
        T-->>H: 限时上传计划
        H->>S: 上传已授权的字节
    end
    H->>T: 提交工具输入与原操作引用
    T->>S: 有素材时核验上传归属、元数据与 revision
    T->>T: 按作用域受理并绑定工作流
    T->>A: 按步骤申请媒体能力与调用供应商
    A-->>T: 结果或外部任务 ID
    T->>T: 记录进度、终态与清理责任
    T-->>H: 短期结果地址、类型和文件名
    H->>H: 验证字节、发布文件并结算 Call
```

1. [生成用例](../../apps/backend/services/tools/src/application/generations.ts)把调用方、主体、租户、工作区与原操作引用一起散列。上传意图另含素材序号、路径和摘要。[文件规则](files-and-assets.md#上传引用与回收)限定两端对素材的权限。另一用户、另一个工作区或另一调用方不能凭同一原始引用完成或取消操作。
2. [任务受理](../../apps/backend/services/tools/src/application/tasks/service.ts)仅接受注册的生成类型。同一归属及操作引用只对应一次任务，相同操作不能更换输入。响应丢失时客户端仍持有 Call 并用相同标识请求。流程按落库记录恢复，不能因为丢失 HTTP 连接而换键重做付费工作。
3. [模型授权](../../apps/backend/services/tools/src/infrastructure/provider/capability-validation.ts)在执行时核对已选模型和用途。任务记录只保存主体和模型引用，禁止存储模型密钥或临时访问令牌。异步视频保留外部 ID 供查询及清理。停止时显式取消同一归属的任务。返回 `cancelled`、`completed` 或 `failed` 表示 Tools 已确认任务终态，供应商清理和已发生费用须独立核对。先于受理到达的取消也建立终态记录。[清理循环](../../apps/backend/services/tools/src/application/tasks/cleanup.ts)处理未完成的外部取消。
4. [工作流](../../apps/backend/services/tools/workflows)交付供应商的限时结果。临时地址只在服务到宿主的交付中使用。两个宿主调用同一个[下载实现](../../packages/platform-client/src/media-download.ts)，建连时检查实际解析结果，拒绝内网、带凭据地址和重定向。单文件按声明长度及实际流量限制为 512 MiB。云端经沙箱发布到会话，本机在授权工作区写入。地址过期不代表持久文件已发布，禁止通过重做付费任务恢复地址。UI 与模型只接收宿主已结算的文件和结果。

调度引擎负责自身执行历史，Tools 对业务结果另行校验。[持久化适配器](../../apps/backend/services/tools/src/infrastructure/persistence/tasks.ts)
只按任务 ID、已绑定的工作流运行 ID 和允许的当前状态提交结果，迟到的旧运行不能覆盖新绑定或已结束的任务。
清理任务退出时释放独占锁，未完成的清理保留给后续对账。

## 部署与切换

重建前停止受理，在原环境排空运行、排队及待清理任务。[Runtime 基线](../../apps/backend/services/runtime/migrations/v1.0.0/v1.0.0.0.up.sql)只包含会话执行数据，生成任务由 [Tools 基线](../../apps/backend/services/tools/migrations/v1.0.0/v1.0.0.0.up.sql) 在独立数据库中创建。World 使用官方 setup，禁止其他执行进程与 Tools 共同消费。核对 [服务声明](../../services.yaml)、工作负载凭据、就绪和网关路径后再开放流量。

## 实现与验证

[生命周期](../../apps/backend/services/tools/src/bootstrap/worker-runtime.ts)在应用数据库、World 和任务核对成功后开放受理。关闭时先停止受理，等待请求与轮询结束，停止观察任务结果，再释放 World、监听器、数据库与遥测。运行 `just test backend/tools` 与 `just build tools`。隔离数据库验收覆盖迁移、启动、同一操作并发提交、跨主体拒绝、取消先到、付费步骤失联与清理恢复。真实供应商和生产隔离环境需要单独验收。
