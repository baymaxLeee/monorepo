# 当前决策：身份、作用域与配置

**已采纳。** 本文决定身份、作用域、服务调用与配置的授权边界。Web、CLI 和 Desktop 的登录流程、凭据存储、续期与撤销见[单点登录（SSO）](single-sign-on.md)。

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
user membership、资源权限校验、模型选择与资源绑定，再向 Runtime 传递短期资源授权。执行宿主据此装配[插件包](agent-plugins.md)。
Runtime 只校验 workload caller、Session/Turn 关联及 capability 的 audience、operation、resource、expiry 与
attempt binding；它的 API、数据库、恢复 envelope 和 plugin context 不接收或持久化产品身份，也不承担
上层租户隔离。Chat 到 Runtime 的 HTTP adapter 不转发任何 `X-Auth-*`。

云端会话在缺少用户请求的情况下续签时，[Chat](../../apps/backend/services/chat/internal/application/service.go) 从个人会话映射取得所有者，[Canvas](../../apps/backend/services/canvas/internal/application/assistant/service.go) 从画布绑定和原轮次的协作者取得身份。两个产品通过 [IAM 成员接口](../../schemas/proto/iam/v1/iam.proto) 核验用户在该租户、工作区的当前角色，再执行资源授权和能力解析。IAM 拒绝禁用账号、非活跃成员及作用域不符的请求。核验失败时停止续签，角色不写入恢复快照。[调用方和作用域测试](../../apps/backend/services/iam/internal/api/rpc/server_test.go)覆盖服务身份与成员身份两层校验。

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
