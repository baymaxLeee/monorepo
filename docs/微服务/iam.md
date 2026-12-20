# IAM

IAM 是 Go 身份服务，拥有账号、凭据、tenant/workspace、成员关系、角色、
refresh token、会话与用户偏好；Gateway 负责公共请求验证，业务服务负责资源授权。

认证端点在服务根路径挂载 login/register/refresh/logout/me，经 Gateway 的
`/api/iam-server/*` 公开。tenant/workspace、成员申请/审批、角色分配与活跃 workspace
切换也由 IAM 提供。完整路由以
[router](../../apps/backend/services/iam/internal/api/http/router/router.go) 为准。

[成员查询 RPC](../../apps/backend/services/iam/internal/api/rpc/server.go)只允许 Chat 和 Canvas 在[会话续签](../ADR/identity-and-configuration.md#身份边界)时查询当前工作区角色。部署时先为 IAM 注入两个产品的调用凭据并启用内部 RPC 端口，再更新产品服务的 `IAM_RPC_TARGET`。登录和种子初始化不参与续签。

[应用端口](../../apps/backend/services/iam/internal/application/store.go)按认证、角色、工作区和初始化拆分。
各用例只接收自己需要的事务能力，业务写入与对应的审计写入共享事务。HTTP 层解析请求元数据。

IAM 以登录会话为撤销边界，负责浏览器授权、原生授权码兑换、刷新凭据轮换与重放检测。三端流程及存储边界见[单点登录（SSO）](../ADR/single-sign-on.md)。受保护的 IAM 路由在验签后检查登录状态，数据库不可用返回 503。兑换或刷新时签发失败返回 500，事务回滚。

Gateway 清除客户端伪造身份头，向下游传递已验证的 tenant、user、workspace 和
roles；不能把 user ID 或任意业务参数作为完整授权。workspace 切换更新会话范围，
服务访问仍需按资源 scope 检查。

[身份与配置决策](../ADR/identity-and-configuration.md)说明 IAM 与 Admin 的
分工；[IAM AGENTS](../../apps/backend/services/iam/AGENTS.md)提供实现入口。
验证：`just test backend/iam`、`just build iam`，涉及 claims/认证时同时验证 Gateway。
