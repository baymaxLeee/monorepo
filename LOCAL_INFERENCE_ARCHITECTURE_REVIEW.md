# 本地与云端执行架构复核

**结论**　原链路存在架构问题。本地 Turn 已在设备上执行，配置、采样、搜索和媒体却需要云端产品服务在线。评分和历史还在界面层重新建立了依赖。单改模型 URL 无法消除这些故障点。现在两条业务路径分别持有执行权，复用代码进入共享包，跨机密钥、受理和存储交给独立的平台所有者。

**边界判断**　按职责划分。本机可以依赖 IAM、Admin 的授权配置、AI Gateway、Storage、Tools 以及面向用户的 Gateway。云端业务指 Chat 的产品会话、Runtime 的服务与沙箱、它们的数据库、队列和恢复逻辑。即使都部署在同一台机器上，也不能让一条路径代替另一条处理请求。产品归属详见[产品矩阵](docs/ADR/client-resource-boundaries.md)。

## 1. 产品入口不决定执行位置

| 使用场景 | 执行者与持久状态 | 允许跨越的边界 |
| --- | --- | --- |
| CLI 创建任务，Desktop 加入并审批 | 同一台机器上同一身份分区的 App Server，SQLite 与已授权项目 | 本地连接协议。第二个观察者不触发新采样 |
| Desktop 新建本地会话 | 与 CLI 相同的本机宿主 | 受限 bridge。打开本地页面不读取云端会话 |
| Web 或 Desktop 访问云端会话 | Chat 管产品对象，云端 Runtime 管执行与 PostgreSQL journal | 平台入口、云端产品 API 与云端执行服务 |
| 两端使用同一模型、技能或文件服务 | 各自宿主发起独立请求 | 共享包和平台契约。相同账号、模型或文件内容均不产生跨端会话关联 |

Desktop 同时展示两端会话摘要，用户选择执行位置后，一次请求只绑定一个宿主。切换视图不转移执行权，不把审批、目录、消息或任务句柄传给另一端。共用前端组件不要求两个后端同时在线。本地仍需要网络、平台身份和可用额度。

```mermaid
flowchart TB
  subgraph Local[本机业务]
    CLI --> L[App Server / 分区 worker]
    DL[Desktop 本地] --> L
    L --> J[(SQLite / 工作区)]
  end
  subgraph Cloud[云端业务]
    W[Web / Desktop 云端] --> C[Gateway → Chat]
    C --> R[Runtime Server]
    R --> P[(云端 journal)]
    R --> X[云端 Sandbox]
  end
  L -. 编译依赖 .-> K[共享内核 / 模型适配 / 工具契约]
  R -. 编译依赖 .-> K
  L --> G[Gateway 用户入口]
  G --> A[AI Gateway]
  G --> S[IAM / Admin 公共配置]
  G --> M[Tools 搜索与媒体]
  R -->|工作负载授权| M
  M --> B[Storage]
  L -->|按限时计划上传素材| B
  R -->|内部模型授权| A
  M -->|单次媒体请求| A
  C -->|产品授权后解析能力| A
```

图只画相关依赖。虚线表示同一份代码分别装入宿主。每个宿主各自实例化内核，持有自己的连接、取消信号和提交权。平台服务无法从一次模型调用恢复或推进任一业务会话。

### 对成熟实现的取舍

- **客户端协议与部署分开。** 同一套会话操作可由进程内客户端、本机子进程或远程宿主承载。这里保留现有本机 socket，因为 CLI 与 Desktop 要同时观察一个活跃会话。每个窗口另起执行者会破坏单写者约束。云端继续使用自己的会话 API，禁止把本机协议直接开放到公网。
- **模型访问与任务访问分开。** 负责执行的宿主向模型端点发起请求。选择远程模型不切换执行位置。用户身份和工作负载身份分别进入受限入口，不能复制上游项目中由开发者自带密钥、自动切换供应商或传输层重放的行为。
- **优先复用现成流解析。** 独立代理可以转发抽象模型增量，但需要维护第二个远程序列化协议。现有两端都能运行官方 SDK，因此只迁移未完整终止、取消及部分工具参数的判断规则。工具审批与等待由当前 journal 决定，不能由连接状态或模型事件直接恢复执行。

## 2. 复核结果

复核以 `b6018929` 为起点。右侧列出替换后的唯一入口。删除的路径只用于说明问题与负向验收。

| 触发点 | 发现的耦合 | 当前责任与代码证据 |
| --- | --- | --- |
| 选择模型、首轮发送、恢复 | 目录已经属于平台，执行配置却要求 Chat 调用云端 Runtime | [用户配置](apps/backend/services/ai-gateway/internal/api/http/models.go)返回当前作用域的公开能力和摘要。[分区 worker](packages/runtime-local/src/runtime-worker.ts)在设备上组装指令 |
| 单步采样、摘要与自动审核 | 供应商 SSE 经云端二次编码，本机再还原 SDK 事件 | [本机模型](packages/runtime-local/src/runtime/local-model.ts)运行官方 SDK。[可信宿主](packages/runtime-local/src/host-runtime.ts)只负责受限传输和身份，流按需求拉取 |
| 插件 | 即使没有平台选择也必须经过 Chat | [合并器](packages/runtime-local/src/runtime/local-plugins.ts)处理空选择与个人插件。[Admin](apps/backend/services/admin/internal/application/agent_plugins.go)校验显式平台选择，在解密前拒绝系统和依赖工作区密钥的插件 |
| 搜索和媒体 | 搜索凭据、素材准备、生成、取消和任务库由云端执行服务持有 | [Tools](docs/微服务/tools.md)拥有独立任务库与工作流。两端通过[同一客户端](packages/platform-client/src/tools.ts)操作，各自发布文件 |
| 历史与评分 | 桌面端需要同时浏览两端历史，打开本地会话后的操作必须由本机受理 | [侧栏](apps/frontend/apps/chat/src/components/ChatConversationSidebar.tsx)分别请求云端和本机摘要，按更新时间合并展示，任一列表失败可独立重试。[评分端口](apps/frontend/packages/ai-elements/src/Conversation/hooks/useMessageFeedback.ts)由当前页面注入。本机校验回复后写入[身份分区](packages/runtime-local/src/runtime/session-store.ts) |
| 云端执行 | 云端产品授权与工具所需用户身份容易混入执行协议 | Chat 完成产品授权后，由 [AI Gateway](apps/backend/services/ai-gateway/internal/application/provider_service.go) 签发不透明的工具授权。Runtime 只把它交给 [Tools](apps/backend/services/tools/src/api/http/middleware/worker-auth.ts)。只有 Tools 能向 AI Gateway 解析主体，不能拿它调用模型 |

## 3. 复用下沉到哪里

- [runtime-core](packages/runtime-core/src/index.ts) 只维护一个 Turn、Step、工具审批、挂起与恢复状态机。两端各自调用 `createSessionRuntime` 注入端口。宿主拥有 journal、租约、资源和结果提交。
- [platform-client](packages/platform-client/src/index.ts) 复用已有 SDK 构造、供应商流适配、网络故障分类、额度投影和素材协议。包中没有用户登录状态、会话库或产品路由选择。云端专用的 stored response 与压缩续接留在[云端模型端口](apps/backend/services/runtime/src/infrastructure/provider/provider-model.ts)。
- [platform-node](apps/backend/libs/platform-node/src) 复用 Node 服务的追踪、PostgreSQL 连接生命周期、Storage 客户端与网络配置。每个服务显式提供自己的调用身份。设备包不加载服务端实现。
- [Tools](apps/backend/services/tools) 保留原有搜索与图片、视频工作流代码，独立部署。搜索与生成属于可被两端调用的操作，独立数据与工作负载身份使它们可以在云端会话停机时运行。AI Gateway 继续专注于模型访问与额度，Storage 继续拥有字节和授权交付。

## 4. 一次采样以谁为准

1. App Server 经 IAM 确定用户和工作区，从 AI Gateway 获取当前模型限制与 `binding`。配置读取不调用供应商。可信宿主保管登录身份，worker 不获得通用请求代理。
2. worker 从本机 journal 投影输入，用 SDK 构造 `store:false` 的 Responses 请求。App Server 核算最终字节数，以固定路径和 `If-Match` 提交。服务端独立限制请求大小、工具类型、内联图片和输出预算，拒绝持久历史引用。详见[准入实现](apps/backend/services/ai-gateway/internal/application/model.go)。
3. [AI Gateway](apps/backend/services/ai-gateway/internal/application/service.go)在同一条 Provider 记录上核对配置、预留和捕获。每个物理尝试只请求一次供应商。已捕获请求即使中断也要结算，不能释放额度后自动重放。
4. [事件转发](apps/backend/services/ai-gateway/internal/application/responses.go)按完整事件处理心跳、结果与用量。本机 SDK 处理模型事件，内核负责可见输出和工具授权。非法事件、缺失终态和部分工具参数不能伪装成成功。取消按 request ID 传回宿主并释放 reader。
5. 本地表示执行和持久化的位置。选入提示的文本、附件和工具结果会传给模型。显式媒体素材经独立授权上传。平台身份、网络、模型与额度故障仍会影响两端。

## 5. 文件、取消与切换

生成属于独立操作。Tools 按调用方、主体与原操作引用受理任务。素材上传绑定具体槽位和摘要，校验已完成的 revision 后才使用。客户端丢失响应时沿用原标识。先取消后提交也不能启动付费步骤。供应商返回的限时地址只用于宿主交付，本机写工作区，云端发布会话文件。临时地址过期不能保证重新下载，也不能据此重做付费操作。

[服务图](services.yaml)声明 Runtime server 和 sandbox 两个角色，Tools 单独使用 8011 端口。切换须先停旧受理和评分发布，排空已付费工作。[Chat 迁移](apps/backend/services/chat/migrations/v1.0.0/v1.0.0.12.up.sql)封存历史设备评分及其待发布事件，云端评分沿用原标识。在途任务或清理责任未完成时，Runtime 增量迁移会拒绝归档。Tools 使用自己的基线和独立 World。没有旧 API、双读写或运行时兼容开关。具体顺序见[部署与切换](docs/ADR/durable-execution.md#部署与切换)。

## 6. 如何证伪隔离

| 断开或改变什么 | 必须观察到什么 | 主要验证入口 |
| --- | --- | --- |
| 不提供 Chat、云端 Runtime 与 sandbox | CLI 与 Electron 能建立本地会话、处理工具和审批。本机宿主不访问云端业务服务。桌面侧栏的云端列表失败不影响本地历史 | [CLI 联调](apps/cli/test/clients.test.ts)、[真实终端](apps/cli/test/terminal.test.ts)、[Electron 联调](apps/desktop/test/electron-smoke.mjs)、[出口限制](packages/runtime-local/test/auth.test.ts) |
| 没有本机执行服务 | Web 会话只走 Chat 和云端 Runtime，侧栏不等待本机历史 | [会话服务](apps/backend/services/chat/internal/api/http/router_test.go)、[侧栏测试](apps/frontend/apps/chat/src/components/ChatConversationSidebar.test.tsx) |
| 换工作区、更新模型、请求托管工具、超额度 | 在供应商调用前拒绝。准入成功后断流仍结算 | [平台模型测试](apps/backend/services/ai-gateway/internal/api/http/models_test.go) |
| 中断部分工具、收到非法事件、关闭客户端 | 不执行半截工具，不保存供应商原文，重连使用原会话 | [模型测试](packages/runtime-local/test/local-model.test.ts)、[本机生命周期](packages/runtime-local/test/runtime.test.ts) |
| 重新打开本地会话、撤销评分、删除会话 | 读取本地评分，撤销与级联删除有效，云端反馈 API 拒绝本机路径 | [本机测试](packages/runtime-local/test/runtime.test.ts)、[Chat 路由](apps/backend/services/chat/internal/api/http/router_test.go) |
| 服务进程退出或重复取消 | 由同一任务和原工作区收口。跨用户、跨工作区与跨宿主引用不能接管 | [取消与作用域测试](apps/backend/services/tools/src/api/http/routes/generations.integration.test.ts)、[清理逻辑](apps/backend/services/tools/src/application/tasks/cleanup.ts) |

客户端夹具能证明协议和宿主独立性。真实签名包、平台供应商、跨进程付费恢复及发布环境隔离需要在对应环境单独验证。
