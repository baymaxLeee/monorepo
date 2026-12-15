# IAM

IAM 是 Go 身份服务，拥有账号、凭据、tenant/workspace、成员关系、角色、
refresh token、会话与用户偏好；Gateway 负责公共请求验证，业务服务负责资源授权。

认证端点在服务根路径挂载 login/register/refresh/logout/me，经 Gateway 的
`/api/iam-server/*` 公开。tenant/workspace、成员申请/审批、角色分配与活跃 workspace
切换也由 IAM 提供。完整路由以
[router](../../apps/backend/services/iam/internal/api/http/router/router.go) 为准。

Desktop 与 CLI 共用[原生客户端浏览器授权](../ADR/identity-and-configuration.md#原生客户端浏览器授权)。Web 确认账号和团队后从受保护的 `POST /session/native` 取得一次性授权码。客户端通过公开的 `POST /login/native` 提交 PKCE 校验值和原回调地址，兑换同一次登录下独立轮换的原生凭据。`login_sessions` 统一管理撤销，`native_grants` 和 `refresh_tokens` 分表存储摘要。刷新或切换工作区时轮换当前凭据。发现重复使用已轮换的凭据或收到退出请求后，IAM 撤销这次登录及其关联授权。其他登录不受影响。校验登录状态时数据库不可用返回 503，签发凭据失败返回 500。客户端收到 5xx 时保留原续期凭据。

Gateway 清除客户端伪造身份头，向下游传递已验证的 tenant、user、workspace 和
roles；不能把 user ID 或任意业务参数作为完整授权。workspace 切换更新会话范围，
服务访问仍需按资源 scope 检查。

[身份与配置决策](../ADR/identity-and-configuration.md)说明 IAM 与 Admin 的
分工；[IAM AGENTS](../../apps/backend/services/iam/AGENTS.md)提供实现入口。
验证：`just test backend/iam`、`just build iam`，涉及 claims/认证时同时验证 Gateway。
