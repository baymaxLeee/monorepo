# 当前决策：身份、作用域与配置

状态：当前。以服务数据模型和路由为依据，不沿用旧 Org 命名或虚构审计服务。

## 模型调用的两种主体

[AI Gateway 路由](../../apps/backend/services/ai-gateway/internal/api/http/router.go)分离 Gateway 用户请求与内部推理请求。读取模型目录不能访问内部接口。Chat 签发给 Runtime 的能力只适用于受信服务链。

| 主体 | 授权路径 | 不可传递的权限 |
| --- | --- | --- |
| 本机 App Server | Gateway 核验 IAM 用户及当前作用域，覆盖外部身份头。AI Gateway 认证 Gateway，使用可信归因和固定本地产品用途，在受限入口逐次检查模型与参数 | 不下发 workload token、内部 invocation grant、上游密钥或可指定的上游地址。用户不能选择计费主体 |
| 云端产品和 Runtime | 产品完成资源授权，按 scope 向 AI Gateway 解析能力。内部调用须校验 workload 与 grant 的受众、主体、用途、provider 和有效期 | 用户令牌不能替代内部调用方身份。云端授权不能进入设备 |

两种入口在 AI Gateway 汇入同一准入与结算实现。本地用 `If-Match`，内部调用用加密授权里的配置摘要。AI Gateway 从同一条 Provider 记录核验版本、参数和额度，配置漂移时拒绝发往上游。公开能力不含密钥或供应商地址。详见[单次推理](sandbox-execution-modes.md#本地推理与-provider-凭据)。

[Tools](durable-execution.md) 持有搜索凭据。Gateway 用工作负载身份和覆盖后的作用域头调用。Runtime 使用自身工作负载身份和独立的 `X-Tool-Grant`。AI Gateway 只向 Tools 解析这份一小时授权。授权不带 Provider ID，不能用于模型调用。搜索不计模型 token。媒体任务另行获取模型能力，素材授权见[文件规则](files-and-assets.md)。

## 身份边界

IAM 拥有账号、凭据、tenant、workspace、成员关系、角色、登录会话和选中的
workspace。AI Gateway 拥有 provider 配置、凭据、模型调用 usage 与 quota ledger；
Admin 拥有 Skill、应用注册、套餐等其他运营配置，并承载 AI Gateway 管理 UI。
管理 UI 不意味着 Admin 拥有 IAM 或 AI Gateway 数据。

Gateway 验证 IAM 签发的身份，剥离调用者伪造的身份头，再传递认证后的
tenant/user/workspace/roles。服务必须检查作用域与资源权限，资源 ID、前端
隐藏按钮、工具参数或 internal caller 身份都不能单独授予业务权限。

类型化内部 RPC 使用显式 Proto/gRPC binding。client runtime 注入不可覆盖的固定 caller
与 workload credential，接收方先认证 workload，再按精确 caller-method matrix 授权。
Gateway 不公开代理 RPC 端口；
Runtime server 和 sandbox 都没有公共 Gateway 路由。内部 API 的解密配置不能原样返回浏览器。

Runtime 是 tenant-neutral 的执行服务例外：Chat/Canvas 等云端产品宿主先完成 tenant、workspace、
user membership、资源权限、模型与插件选择，再向 Runtime 传递冻结的 Session capability 或去密 snapshot。
Runtime 只校验 workload caller、Session/Turn 关联及 capability 的 audience、operation、resource、expiry 与
attempt binding；它的 API、数据库、恢复 envelope 和 plugin context 不接收或持久化产品身份，也不承担
上层租户隔离。Chat 到 Runtime 的 HTTP adapter 不转发任何 `X-Auth-*`。

[Platform](../../apps/frontend/apps/platform/src/auth/session.ts) 统一提交页面登录、注册、刷新、退出及工作区切换。Web 访问令牌和刷新任务只保存在模块内存，浏览器管理 HttpOnly 刷新 Cookie。同一页面合并并发续期。在支持 [Web Locks](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API) 的安全上下文中，同源标签页串行访问登录、续期、退出、切换和授权接口。[传输层](../../apps/frontend/packages/api/src/http.ts)只锁住 HTTP 请求，避免在鉴权预检或 401 恢复时等待自己。远程 HTTP 缺少这项跨标签页保护。Desktop 通过受限桥接请求原生主进程完成登录、续期、切换和退出，页面只接收短期访问令牌和用户信息。页面不得直接调用生成 IAM 登录、退出或切换操作绕过会话提交和清理。普通身份查询仍使用生成客户端。

`@repo/shared/platform` 只保存 Platform 注册的鉴权能力入口，不保存凭据、刷新任务或
IAM 请求实现。按应用打包的 `@repo/api` 通过该入口获取请求凭证和请求刷新，
Chat 用户菜单也通过它请求退出与切换 workspace，避免跨应用源码依赖。
不得通过 localStorage/sessionStorage 持久化 token 来弥补模块隔离。
回归测试见 [Platform session tests](../../apps/frontend/apps/platform/src/auth/session.test.ts)。

### 原生客户端浏览器授权

平台是 Web、Desktop 和 CLI 的统一登录入口。Desktop 和 CLI 共用[浏览器回调](../../packages/runtime-local/src/browser-login.ts)和[凭据管理器](../../packages/runtime-local/src/native-login.ts)。首次原生登录遵循 [RFC 8252](https://www.rfc-editor.org/rfc/rfc8252.html) 的外部浏览器、回环回调与 PKCE 模式。用户在系统浏览器中复用 Web 身份或登录并选择团队，在顶层授权页核对身份后允许本机两个客户端访问。平台沿用自己的 IAM JSON 接口。远程正式站点必须使用 HTTPS。HTTP 回环回调的例外不适用于远程站点。

| 位置 | 保存的内容 | 生命周期 |
| --- | --- | --- |
| [IAM](../../apps/backend/services/iam/migrations/v1.0.0/v1.0.0.0.up.sql) | `login_sessions` 关联用户和撤销状态。`native_grants` 保存绑定挑战和回调的一次性码摘要。`refresh_tokens` 保存各端刷新凭据的摘要、工作区、有效期和轮换关系 | 一次 Web 登录及其授权的原生客户端共享 `sid`。每次签发的访问令牌都有独立的 `jti`。其他登录独立 |
| Web | 浏览器管理刷新 Cookie，页面内存保存短期访问令牌 | 页面重载时用 Cookie 续期。授权原生端不消耗 Web 续期凭据 |
| Desktop 与 CLI | 本机按平台隔离的同一份原生凭据 | 共用一次授权和续期结果。原生端和 Web 各自选择工作区、轮换自己的凭据 |

```mermaid
sequenceDiagram
    participant N as Desktop 或 CLI
    participant B as 系统浏览器
    participant I as IAM
    N->>N: 取得授权锁并重读，仅无有效登录时写入待登录代次
    N->>N: 生成 state 和 PKCE 校验值，监听随机回环端口
    N->>B: 打开 /oauth/authorize，携带 S256 挑战和回调地址
    B->>I: 确认后 POST /session/native，带浏览器身份和挑战
    I-->>B: 一分钟有效的一次性授权码
    B->>N: GET /auth/callback，携带 state 和授权码或拒绝标记
    N->>I: POST /login/native，带授权码、原始校验值和回调地址
    I-->>N: 同一登录下的原生访问令牌、用户和独立的刷新 Cookie
    N->>N: 在提交锁内核对待登录代次，一致才原子保存登录
```

- [授权页](../../apps/frontend/apps/platform/src/pages/native-login.tsx)限定客户端 `comer`、响应类型 `code`、挑战方法 `S256` 和精确的 `http://127.0.0.1:<port>/auth/callback`。客户端独立生成 32 字节随机 state 和 64 字节随机校验值。回调校验 Host、路径和 state，拒绝重复参数，错误请求不消耗回调。成功、拒绝、取消或五分钟超时后关闭监听。访问令牌、刷新凭据和校验值不进入 URL。
- [IAM](../../apps/backend/services/iam/internal/application/auth.go) 核对 Bearer、浏览器刷新凭据、登录标识及页面展示的账号和团队。仅 Web 凭据能发起授权。发码和兑换均在[事务](../../apps/backend/services/iam/internal/infrastructure/persistence/repositories/tokens.go)中检查登录与成员资格。授权码按挑战和精确回调地址校验，兑换时加锁并删除，成功后不能重复使用。新建登录、兑换和轮换均在签名成功后提交，签名失败时回滚本次凭据变更。原生客户端不读取浏览器或 Electron Cookie。
- 同一 macOS 用户、运行目录及平台 origin 共用 `auth/<origin 的 SHA-256 摘要>/session.json`。私有目录权限为 `0700`，文件权限为 `0600`。文件含访问令牌、过期时间、用户、刷新 Cookie 和登录代次，同一系统用户可读取。读取时拒绝符号链接、多重硬链接、权限过宽及非本人文件。写入同目录私有临时文件，刷盘后原子替换。新进程首次恢复未临期凭据时先向 IAM `/me` 核实身份与工作区。CLI 脚本仅复用已授权的登录。
- [凭据存储](../../packages/runtime-local/src/credential-store.ts)只在读取、核对快照和提交时持有跨进程提交锁。等待浏览器、兑换授权码、轮换和撤销都在提交锁外。首次授权另用跨进程独占锁，另一端等候并读取已提交的登录。进程退出由操作系统释放锁。待登录记录只含平台地址、代次和待登录标记。取消或失败只删除本次标记。退出或后续登录已替换快照时，迟到响应不能写回或删除现有登录。
- 临近过期或访问令牌收到 401 时，续期与切换工作区共用单独的跨进程轮换锁。取得锁后重读，优先复用另一进程轮换的令牌。登录代次、账号、租户或工作区变化时旧进程停止续期。切换成功产生新代次，目标工作区无效或成员资格被拒时，仍可用原工作区。切换请求明确因访问令牌无效被拦截时，保留刷新凭据，续期后重试一次。身份核验和模型列表读取允许恢复后再试一次，消息、命令和工具不重放。
- 网络中断、超时、HTTP 408、429 和 5xx 保留本机凭据。主动续期失败时，CLI 和 Desktop 只在原访问令牌未过期且未被拒绝时继续使用，并在有效期内再次尝试。刷新返回 401 时按快照删除失效凭据。成员资格失效时停止使用原身份。服务端已轮换但新凭据未保存时可能需要重新授权。
- 按 [RFC 9700 第 4.14.2 节](https://www.rfc-editor.org/rfc/rfc9700.html#section-4.14.2) 检测重复使用已轮换的刷新令牌。发现重放或任一端显式退出，IAM 撤销该次登录，拒绝关联的身份核验、续期与未兑换授权码。其他独立登录不受影响。仅验证签名的 Gateway 业务接口仍可接受未过期的短期令牌，已打开的页面不会收到即时退出推送。
- Desktop 或 CLI 退出先在提交锁内删除本机登录，再用刷新 Cookie 请求 IAM 撤销。本机文件损坏时仍验证权限并允许删除。无法提取 Cookie 时不能远程撤销。平台撤销失败由 CLI 报错或 Desktop 页面提示。Web 退出后，原生端在下次验证或续期时发现失效。关闭程序保留登录，三端退出均保留会话历史。

## Provider、Quota 与 Skill

Provider 凭据在 AI Gateway 加密保存；公开形态脱敏，内部调用经 workload caller
授权。连接测试验证声明的协议/能力。文本模型 dialect 显式配置，token 单位在
公开配置边界换算；数据库/内部契约保持精确值。URL、超时、预算等策略要有
真实产品或运行约束，不靠模型命名猜能力。

AI Gateway 的 Provider 列表与单项查询对所有已认证用户开放，Chat、Canvas、Desktop 等产品直接消费
同一查询接口，不建立产品代理或第二份目录。创建、修改、删除、批量删除、设默认和连接测试只对
`super_admin` 开放，`workspace_admin` 不拥有 Provider 管理权限。查询响应只返回 masked credential；
明文凭据、grant 与 capability token 只存在于 AI Gateway 到受信 workload 的内部 capability 路径。

所有服务的外部 AI 请求只进入 AI Gateway；AI Gateway 自身不调用 IAM、Admin 或产品服务。
调用方先认证资源与用户，再传递不可解释的 user/tenant/workspace/product 归因。V1 只执行
平台范围的 `user + llm_tokens + calendar_month` policy：调用前原子 reserve，确认即将发送后
capture，终态 usage exact settle；无法取得终态 usage 的已捕获请求按预留量保守结算，只有确认
未发往 provider 的请求才 release。进行中的 captured attempt 由 AI Gateway 心跳续租；崩溃遗留的
reserved attempt 超时释放，captured attempt 超时按预留量结算，不能永久占用额度或被错误退款。
Provider URL 在写入时和每次实际建连时都拒绝 private/reserved address，避免 DNS rebinding 绕过
唯一 outbound 边界。tenant/workspace/product 仅记录归因，不参与 V1 限额。
Admin 可配置单用户 limit，缺省 policy 仅在首次启动物化，环境变量不是持续覆盖数据库的第二真源。

Skill 编辑文件树与唯一已发布快照由 Admin 拥有；发布原子覆盖，消费者只加载
启用的发布快照。文本可精确编辑，binary/ZIP 使用 Asset revision 与 snapshot
Claim。执行时初始只暴露 metadata，激活后逐步披露资源；服务启动不隐式同步
远端仓库。系统不提供可配置 Agent/Bot 或按 profile 装配运行时的能力。

授权、审计和事务由资源所属服务承担，不引入不存在的统一 audit 服务或通用
权限 mega-SDK。共享 transport 传递身份，不拥有业务模型或授权决策。

## 取舍与验证

显式 scope 和 caller allowlist 避免把网络可达性或模型输出当成可信身份。缓存不能取代 owner，
每次需要的可变权威引用按所属服务契约刷新。

入口：[IAM application](../../apps/backend/services/iam/internal/application)、[AI Gateway](../../apps/backend/services/ai-gateway)、
[Gateway auth](../../apps/backend/services/gateway/internal/api/http/middleware/auth.go)、
[Admin application](../../apps/backend/services/admin/internal/application)。
验证跨 tenant/workspace 拒绝、伪造头剥离、未知 caller、缺省/无效配置、
凭据公开脱敏与审批拒绝；契约变化同时验证生成客户端与消费者。
