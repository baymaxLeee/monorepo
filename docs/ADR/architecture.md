# 当前决策：服务与代码边界

状态：当前。维护方式：原地更新；旧版本从 Git 追溯。

## 架构

仓库交付三个产品。目录按照产品入口和构建责任划分。

| 产品 | 源码入口 | 交付边界 |
| --- | --- | --- |
| [CLI](../../apps/cli/README.md) | `apps/cli/` | 独立的终端程序和本机执行资源 |
| [Desktop App](../../apps/desktop/README.md) | `apps/desktop/` | 独立的 Electron 安装包。复用浏览器构建产物和本机执行资源 |
| 云端服务 | `apps/frontend/` 与 `apps/backend/` | Web 入口和在线服务分别部署。Platform 加载 Chat、Canvas 和 Admin 微前端 |

微前端代码与浏览器公共能力分别位于 `apps/frontend/apps/` 和 `apps/frontend/packages/`。后端服务与专用基础设施分别位于 `apps/backend/services/` 和 `apps/backend/libs/`。根 `packages/` 承载跨产品代码。所有 JavaScript/TypeScript 项目使用根 `pnpm-workspace.yaml` 与单一 lockfile，Python 和 Go 保留各自原生 workspace，由根 just CLI 统一入口。

[services.yaml](../../services.yaml) 是后端 runtime、端口、公开路径、binding、数据库和 OpenAPI 产物的唯一组合声明。每个 binding 显式列出 `http`/`rpc` transport，同一依赖可以同时使用两者；校验器据此核对本地、Kubernetes 与 Single-VPS 的 `*_SERVICE_URL`/`*_RPC_TARGET`，不再按调用方名称猜 transport。公开业务服务必须声明可离线重建的 OpenAPI artifact；IAM 也属于该契约链，不再由前端复制身份 DTO。目录发现只能发现代码项目，不能推导服务权限或网络连接。`check-services.py` 验证本地与部署面一致，不生成第二套部署配置。

Gateway 是唯一公共 API 边缘，承担认证、CORS、限流、反向代理与 trace 传播，不承担业务聚合。
Runtime server 与 sandbox 只提供内部接口。云端会话从 Chat 进入 Runtime。本地会话从原生客户端进入本机 App Server。Platform 通过 Module Federation 加载界面资源。

## 所有权与依赖

- 服务不导入其他服务源码、不读写其他服务数据库；通过声明的 HTTP 或 RPC binding 调用对方。跨栈/跨服务契约由 [schemas](../../schemas/AGENTS.md) 管理；多语言同步调用的生成、认证、trace、deadline 与错误边界见 [内部 API 传输决策](inner-api-transport.md)。
- 应用是依赖图叶节点，其他 app/package 不依赖其源码；共享包通过公开 exports 消费。运行时协作通过 URL、事件或后端状态，不跨 app 读取私有 store。
- 共享实现需要真实多消费者，或必须集中处理的安全/协议原因。提取前列明消费者、需要和当前位置，选择共享实现、只共享契约或继续服务本地实现。
- `libs/` 不放领域模型；不为语言对称性创建 kernel/transport 包。认证、数据库事务和加密不得随普通工具函数一起抽进大内核。

服务内按 `bootstrap`、`api`、`application`、`domain`、`infrastructure` 分责。 `api -> application`，纯领域规则不依赖框架、ORM 或 SDK；CRUD 不建占位 domain。ORM 模型属于 infrastructure。各资源在路由、用例、契约、持久化层保持明确归属。

### 应用宿主与组合根

所有语言使用同一套逻辑边界，但保留语言惯用的文件、包和框架；统一的是职责、依赖方向与进程协议，
不是用一个跨语言 framework 统一语法。

| 边界 | 唯一职责 | 禁止 |
| --- | --- | --- |
| entrypoint | 创建进程级取消信号，调用一个 bootstrap 入口，记录终止错误并设置退出码 | 组装 repository/client/router，读取业务配置，启动后台任务 |
| `bootstrap` | 加载并校验配置，初始化 observability/adapters/use cases/router，管理 server/worker 生命周期与有序关闭 | 放业务规则、HTTP DTO、SQL 或 provider policy |
| `api` | transport 解码、校验、鉴权上下文、调用 application、编码协议错误 | 直接访问数据库或拼装外部 SDK/client |
| `application` | 一个用例内的业务编排、事务边界，以及由用例消费方定义的 ports | 导入 `api`、具体数据库/HTTP/Redis adapter 或进程 bootstrap |
| `domain` | 需要跨用例保护的纯业务不变量与状态转换；简单 CRUD 可以不存在 | 导入框架、ORM、网络、环境变量或进程状态 |
| `infrastructure` | 实现 application/domain ports：持久化、缓存、内部 HTTP、provider、telemetry adapter | 被 domain 反向依赖，或拥有业务流程顺序 |

依赖方向固定为 `api -> application -> domain`；`infrastructure` 向内实现 consumer-owned port；
`bootstrap` 是唯一可以同时看到 transport、application 与具体 adapters 的 composition root。
`just check-repo` 通过[依赖检查](../../scripts/backend-architecture.mjs)核对 Go、TypeScript 和 Python 的静态导入、入口与层间方向。API 层禁止直接依赖数据库客户端，包括 Go 的 `database/sql`。应用和领域层还检查数据库、工作流、传输实现以及 Node 进程模块的直接导入。Python 的 `from src import infrastructure` 与直接导入子包受同一层级约束。动态拼接的模块名、函数内部的网络行为和事务归属仍需走读与集成测试。

[存量清单](../../apps/backend/architecture-import-exceptions.json)按源文件和导入目标逐条匹配。每次替换以下归属路径时，同步删除消失的条目。新依赖、重复或已失效条目会导致检查失败。

| 负责服务 | 保留范围与删除条件 |
| --- | --- |
| AI Gateway | 原生模型代理在应用层仍使用 `net/http`。代理拆出传输实现时，连同响应头、取消、流式计量与结算测试一起迁移 |

服务内不再建立含义重叠的通用 `app` 层。复杂服务按业务 capability 在每层内继续分包，模块可以导出
自己的 `Module`/`Bindings` 装配函数，由 bootstrap 聚合；禁止把全部依赖继续堆进一个数百行 constructor，
也禁止引入运行时 service locator 或反射 DI 容器。

语言映射如下：Go 使用 `cmd/<role>` 与 `internal/{bootstrap,api,application,domain,infrastructure}`；
TypeScript 使用 `src/cmd/<role>` 与 `src/{bootstrap,api,application,domain,infrastructure}`；Python 使用
`src/main.py`（或多角色 `src/cmd/<role>.py`）与相同的 `src/{bootstrap,api,application,domain,infrastructure}`。
一次性 seed/backfill/migrate 是独立 role entrypoint，不伪装成 server 的位置参数。
同一服务的不同进程只启动各自负责的监听器和后台任务。入口可装载框架要求的环境或构建产物。
Go 服务共用[监听与退出管理](../../apps/backend/libs/httpserver-go/lifecycle/host.go)，先绑定全部端口，再启动服务和工作协程。
Node 服务共用[周期任务与关闭管理](../../apps/backend/libs/platform-node/src/lifecycle.ts)，同一轮询不能重叠，退出须等待已开始的工作。
Python 用 ASGI lifespan 管理任务组和资源栈。应用依赖通过构造函数、闭包或参数传入，测试可单独替换端口。

所有常驻角色遵循同一进程协议：启动时一次性校验不可变配置；在有界 timeout 内建立必需依赖；
`livez` 只表达进程存活，`readyz` 在依赖未就绪或 drain 后停止接流量；HTTP server 和 worker 都监听
同一个取消上下文；关闭顺序为 stop admission/readiness → drain HTTP/worker → close adapters → flush telemetry。
后台 goroutine/task 的错误必须返回 bootstrap owner，禁止在子 goroutine 内 `os.Exit`。这些约束对应
[Go module layout](https://go.dev/doc/modules/layout)、[Go consumer-owned interfaces](https://go.dev/wiki/CodeReviewComments#interfaces)、
[hexagonal architecture ports/adapters](https://docs.aws.amazon.com/prescriptive-guidance/latest/hexagonal-architectures/best-practices.html)、
[Kubernetes probes](https://kubernetes.io/docs/concepts/configuration/liveness-readiness-startup-probes/) 和
[OpenTelemetry semantic conventions](https://opentelemetry.io/docs/specs/semconv/) 的公开实践。

用例决定哪些写入必须原子完成，持久化适配器负责锁、提交和回滚。外部调用前先提交必要的意图或领取记录，
返回后按业务版本和执行身份条件提交。租约续期不能恢复已经失效的写权限，任务终态与本地调度记录的完成应原子提交。
跨服务所有权变化通过持久 intent/outbox 与幂等接收方收敛，不模拟跨库事务。语言特定约束在[后端规则](../../apps/backend/AGENTS.md)及服务 AGENTS。

## 取舍与验证

这保留运行时和部署自治，代价是必须同步契约、绑定与部署入口。选择显式所有权而非目录自动注册、服务间源码共享或统一数据层，避免局部修改改变另一服务业务。

验证入口：`just check-repo`、`just lint`、受影响测试和构建；契约变化执行 `just sync`。结构变化还验证 install/dev/部署路径。业务所有权见[词表](../领域模型/index.md)，不在本文件复制服务清单。

## Sandbox 边界的共享判断

| 能力                  | 消费者                         | 选择                                               |
| --------------------- | ------------------------------ | -------------------------------------------------- |
| 沙箱生命周期/命令 API | Runtime server → sandbox role | OpenAPI 契约与 Runtime 自有的 `RuntimeSandboxClient` |
| 原件流式读取 | Runtime server 的 sandbox bridge → Storage | 扩展既有 Storage transport client，沿用 scope 鉴权 |
| 进程监督/文件传输 | Runtime sandbox role | Runtime 私有，不抽取通用业务库 |

Runtime sandbox 独占容器和 Pod 控制权限。Runtime server 持有调用凭据，Tools
无此权限。这隔开了模型/业务凭据与高权限执行控制面；部署与故障语义见 [Sandbox](../微服务/sandbox.md)。

## 公共工具能力

[Tools](durable-execution.md) 承载网络搜索和图片、视频生成。它使用自己的工作负载身份、任务库和 Workflow World，只调用 AI Gateway、Storage 及配置的搜索供应商。任务进程没有控制沙箱的权限。Gateway 和 Runtime 分别通过已认证的 HTTP 入口访问同一个服务。

## Agent harness 的共享判断

[两条业务路径](client-resource-boundaries.md)分别拥有会话、恢复和副作用。无状态的模型 SDK、请求与错误处理归 `@repo/platform-client`，共享执行语义归 `@repo/runtime-core`，服务端通用传输归 `@backend/platform-node`。身份、授权配置、计量和文件由对应平台服务管理。平台层不得回调任一业务服务。

落地时同时检查包依赖和运行时出口。现有依赖图只能证明声明关系，不能发现经 Gateway 发往 Chat 的本地请求。验收需要分别移除另一侧进程并记录全部出口。

[云端服务](../../apps/backend/services/runtime/src/application/agent/runs/run.ts)与[本机宿主](../../packages/runtime-local/src/runtime/session-manager.ts)通过 `@repo/runtime-core` 的 `createSessionRuntime` 注入持久化、模型和执行环境。本地会话由 CLI 和 Desktop 通过本机 App Server 共享。Web 和 Desktop 通过 Gateway 和 Chat 访问云端会话。[依赖图测试](../../scripts/repository.test.mjs)核对宿主、产品层、插件层、内核和设备适配器的依赖方向，以及两个本地客户端对宿主包的直接依赖。见[产品边界](client-resource-boundaries.md)和[内核契约](agent-runtime.md)。

内核负责[长期记忆](long-term-memory.md)，宿主提供存储和授权。[插件包](../../packages/agent-plugins/src/extension.ts)组合 MCP、Skill 和 CLI，[共享产品层](../../packages/agent-product/src/plugin-manager.ts)按任务激活[随包扩展](agent-plugins.md)并回收资源。两端共用[浏览器扩展](../../packages/agent-plugins/plugins/browser/index.ts)，按执行位置提供浏览器进程和文件访问能力。[桌面扩展](../../packages/agent-plugins/plugins/desktop/index.ts)只在本机提供。两种扩展通过同一插件包的独立子路径导出。内核不依赖插件包，宿主负责提供执行端口和分发原生程序。
