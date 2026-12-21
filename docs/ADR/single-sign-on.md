# Web、CLI 与 Desktop 单点登录（SSO）

**已采纳。** Platform 是统一登录入口，IAM 持有登录会话和撤销权。Web 与原生端共享一次登录的标识，各自持有、轮换刷新凭据。同一 macOS 用户、运行目录和平台下的 [CLI](../../apps/cli/src/cli/auth-login.ts) 与 [Desktop](../../apps/desktop/electron/platform-session.ts) 共用一份原生凭据，任一端均可独立完成首次授权。

**决策键**　用户已经在一个入口登录，打开另一个入口时，哪些步骤可以省略，凭据由谁保管，退出会影响哪些客户端？

## 用户切换入口时会发生什么

| 起点 | 打开另一个入口 | 用户看到的行为 |
| --- | --- | --- |
| 系统浏览器已登录 Web | 首次运行 `comer`、`comer login` 或在 Desktop 登录 | 浏览器展示账号和团队。确认允许后即可使用，两端共用这次授权 |
| 只安装了 CLI，浏览器尚未登录 | 从终端进入平台 | 在系统浏览器登录并选择有效团队，确认后返回终端。同一浏览器保留 Web 登录，全程无需 Desktop |
| CLI 或 Desktop 已获授权 | 在同一用户、运行目录和平台下打开另一端 | 核验或续期现有凭据，无需再次打开浏览器。非交互 CLI 没有凭据时提示先登录 |
| 换浏览器配置文件、设备、系统用户、运行目录或平台 | 打开 Web 或原生端 | 浏览器按自己的 Cookie 恢复，原生端按本机凭据恢复。缺少相应凭据时，需在该环境登录或授权 |

Web 使用正在访问的 Platform。CLI、Desktop 开发入口和安装包构建共用[站点校验](../../packages/runtime-local/src/platform-url.ts)。[桌面开发命令](../../scripts/app.mjs)默认选择本机 Platform，显式选择 VPS 时使用 CLI 和安装包构建的默认测试站点。自定义站点与参数优先级见[桌面启动说明](../../apps/desktop/README.md)和[启动测试](../../scripts/app.test.mjs)。[安装包](../../apps/desktop/electron/embedded-platform.ts)在构建时固定站点。原生客户端独立登录、续期和退出。站点不可达时报告失败，避免将凭据发往其他站点。

“此计算机”和“云端”仅决定会话由谁执行，切换执行位置沿用当前身份。[本地 App Server](local-app-server.md)仅在使用本机能力时按需连接。登录不会把本机历史上传到云端，也不会授予项目目录、模型或资源权限，详见[产品矩阵](client-resource-boundaries.md)与[作用域和服务授权](identity-and-configuration.md)。

## 登录标识与凭据存储

一次 Web 登录创建一个 `sid`。由它授权的原生端沿用这个 `sid`。每次签发的访问令牌有独立的 `jti`，同机 CLI 和 Desktop 可同时使用同一次原生签发的令牌。同一账号再次独立登录会取得另一个 `sid`。

| 位置 | 保存什么 | 边界 |
| --- | --- | --- |
| [IAM 数据库](../../apps/backend/services/iam/migrations/v1.0.0/v1.0.0.0.up.sql) | `login_sessions` 记录用户和撤销时间。每条 `refresh_tokens` 记录凭据摘要、客户端类型、工作区、有效期和轮换关系。`native_grants` 保存绑定挑战与回调的授权码摘要 | IAM 不保存可直接重用的授权码、刷新凭据或访问令牌明文 |
| [Web](../../apps/frontend/apps/platform/src/auth/storage.ts) | 浏览器管理 HttpOnly 刷新 Cookie，页面内存持有访问令牌。页面重载后用 Cookie 续期 | `localStorage` 中的用户资料仅供展示，不能用于鉴权或改写现有令牌对应的身份。令牌不进入浏览器 Web Storage |
| [CLI 和 Desktop 主进程](../../packages/runtime-local/src/credential-store.ts) | `$COMER_HOME/auth/<SHA-256(origin)>/session.json` 保存平台、登录代次、用户、访问令牌、到期时间和原生刷新 Cookie。运行目录默认 `~/.comer` | 文件是明文，同一系统用户可读。目录 `0700`，文件 `0600`。拒绝符号链接、多重硬链接、他人所有或权限过宽的凭据文件 |
| [Desktop 页面](../../schemas/desktop/bridge.ts)与本地宿主 | 页面通过受限桥接取得短期访问令牌和用户。本地连接使用短期令牌向 IAM 核验工作区 | 原生刷新凭据留在 CLI 与主进程，不交给渲染页面、worker 或会话 journal |

Web 和原生端各自轮换，避免任何一端刷新时让另一端的凭据失效。首次授权把浏览器选中的工作区带给原生端，此后两边可以分别切换。CLI 和 Desktop 共用同一个原生工作区，切换后旧进程不能静默继承新身份。

## 原生客户端浏览器授权

采用 [RFC 8252 的系统浏览器和回环回调](https://www.rfc-editor.org/rfc/rfc8252.html#section-7.3)与 [PKCE S256](https://www.rfc-editor.org/rfc/rfc7636.html#section-4.2)。平台使用自己的 [IAM JSON 接口](../../apps/backend/services/iam/internal/api/http/router/router.go)，下图省略 Gateway 的 `/api/iam-server` 前缀。

```mermaid
sequenceDiagram
    actor U as 用户
    participant N as CLI 或 Desktop 主进程
    participant B as 系统浏览器中的 Platform
    participant I as IAM
    N->>N: 取得授权锁，重读后仍无凭据才登记待登录代次
    N->>N: 生成 state 和 PKCE 校验值，监听随机回环端口
    N->>B: 打开 /oauth/authorize，带挑战、state 和回调地址
    alt 浏览器已有有效登录
        B->>I: 恢复 Web 会话
    else 浏览器尚未登录
        U->>B: 在平台登录并选择团队
        B->>I: 创建 Web 登录
    end
    B->>U: 展示账号、团队和本机授权范围
    alt 用户允许
        U->>B: 允许登录
        B->>I: POST /session/native，带 Web 身份和挑战
        I-->>B: 一分钟有效的一次性授权码
        B->>N: 回环回调，带 state 和授权码
        N->>I: POST /login/native，带授权码、校验值和原回调地址
        I-->>N: 同一 sid 的原生访问令牌、用户和独立刷新 Cookie
        N->>N: 核对待登录代次，原子保存
    else 用户拒绝
        B->>N: 回环回调，带 state 和 access_denied
        N->>N: 只清除本次待登录记录
    end
```

- [授权页](../../apps/frontend/apps/platform/src/pages/native-login.tsx)只允许浏览器顶层页面处理 `comer` 的授权码请求。用户必须确认显示的账号和团队。IAM 核对 Bearer、Web 刷新 Cookie、登录标识、用户和工作区，原生凭据无权再次发码。
- [原生回调](../../packages/runtime-local/src/browser-login.ts)只监听 `http://127.0.0.1:<port>/auth/callback`。每次生成独立的 32 字节随机 state 和 64 字节随机校验值。回调核对 Host、路径、state 和参数唯一性。无效请求不消耗回调。成功、拒绝、取消或五分钟超时均关闭监听。访问令牌、刷新凭据和校验值不进入 URL。
- [IAM 发码与兑换](../../apps/backend/services/iam/internal/infrastructure/persistence/repositories/tokens.go)都核验登录和有效成员资格。授权码与挑战、精确回调地址绑定。兑换在事务内加锁并删除该码，并发兑换只能成功一次。[签发](../../apps/backend/services/iam/internal/application/auth.go)失败时回滚本次登录、兑换或轮换的凭据变更。

## 续期、并发与工作区切换

**Web。** [Platform](../../apps/frontend/apps/platform/src/auth/session.ts)统一提交登录、注册、续期、退出和工作区切换。页面内合并并发续期，按操作代次丢弃迟到响应。各微前端通过 `@repo/shared/platform` 请求鉴权能力，不各自管理刷新任务或直接调用生成的登录接口。在支持 [Web Locks](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API) 的安全上下文中，同源标签页串行发送改变 Cookie 或申请授权码的请求。[传输层](../../apps/frontend/packages/api/src/http.ts)只锁 HTTP 交换，鉴权预检和 401 恢复在锁外执行，避免等待自身。

**原生端。** [凭据管理器](../../packages/runtime-local/src/native-login.ts)按平台和运行目录协调两个进程。新进程恢复尚未临期的登录时，必须通过 IAM `/me` 核实身份与工作区。CLI 的 `exec`、`resume`、`list`、`stop` 会立即连接[本机宿主](local-app-server.md#认证授权与转发)，由该次握手执行核验。客户端只接受与本机凭据预期分区相符的结果。独立登录、空白编辑器与 Desktop 恢复登录时自行向 IAM 核验，无需等待本机服务。两条路径均在核验后重读凭据，拒绝已退出或已更换的身份。同一代次内发生轮换时，已有连接须按新令牌重新授权。

三种操作各有独立的跨进程锁，进程退出后由操作系统释放。

| 操作 | 如何保证一致性 |
| --- | --- |
| 首次授权 | 取得授权锁后重读，另一端已完成授权就直接复用。待登录记录仅含平台、代次和标记。失败或取消只能清理自己的记录 |
| 续期或切换工作区 | 取得轮换锁后重读，优先复用另一端刚轮换的令牌。代次、账号、租户或工作区变化时停止沿用旧身份。切换成功建立新代次，目标团队拒绝准入时保留原有效登录 |
| 读写与删除 | 在提交锁内核对快照，私有临时文件刷盘后同目录原子替换。等待浏览器和网络请求都在提交锁外。退出或重新登录后，旧响应不能覆盖新记录或恢复已删除的登录 |

网络中断、超时、HTTP 408、429 或 5xx 时保留原生凭据。主动续期失败后只继续使用仍有效且未被拒绝的访问令牌。刷新返回 401 时按快照删除失效凭据。切换工作区明确被 Gateway 以 `invalid_access_token` 拒绝时，先续期再重试一次。原生端允许恢复身份核验和模型列表读取，禁止自动重放消息、命令和工具。服务端轮换成功但本机未能保存时可能需要重新授权。

## 退出与撤销

| 事件 | 影响 |
| --- | --- |
| 关闭应用、终端或浏览器标签 | 不主动撤销登录。再次打开时按各自凭据恢复 |
| 主动退出 | Web 清理页面状态，由 IAM 清除浏览器 Cookie。原生端先在提交锁内删除共享文件，再用原生刷新 Cookie 请求撤销。IAM 根据未过期的刷新凭据找到并撤销对应的 `sid`，其他独立登录和会话历史保留 |
| 已轮换且尚未过期的刷新凭据再次用于续期或切换工作区 | [IAM](../../apps/backend/services/iam/internal/infrastructure/persistence/sql/tokens.sql)保留替换关系，按 [RFC 9700 §4.14.2](https://www.rfc-editor.org/rfc/rfc9700.html#section-4.14.2) 检测重放。在失败的轮换事务之外撤销该 `sid`，同时阻止 Web 和原生端继续续期 |
| [成员审批或角色变更](../../apps/backend/services/iam/internal/application/workspaces.go)、[授予平台角色](../../apps/backend/services/iam/internal/application/roles.go)等需要更新授权的操作 | IAM 可在同一事务撤销受影响用户的全部登录，范围跨越多个 `sid` |

**撤销的生效时点。** IAM 拒绝已撤销登录的身份核验、刷新和未兑换授权码。其他端在下次核验或续期时发现失效，没有即时退出推送。[Gateway](../../apps/backend/services/gateway/internal/api/http/middleware/auth.go)对普通业务请求无状态验签，已签发的访问令牌仍可能用至过期。若无法连到 IAM，客户端提示未确认撤销。损坏的本机文件经权限检查后可删除，无法取出刷新 Cookie 时也无法远程撤销。

## 取舍与部署边界

- 系统浏览器可以复用平台登录，用户仍能核对即将授予本机的团队权限。代价是首次授权需要可交互的浏览器和本机回环回调。原生端不收集密码、不读取浏览器 Cookie，也无需常驻 Desktop 代办登录。
- 共用原生凭据让两个独立安装包复用一次授权，代价是信任同一系统用户下的本机进程。共享刷新凭据的范围止于本机，Web 保持独立轮换。IAM 负责统一撤销，避免把可重用的客户端凭据同步到各业务服务。
- 正式站点使用 HTTPS 和安全 Cookie。除本机回环地址外，原生客户端只允许当前[单 VPS](../../infra/single-vps/README.md) 测试入口 `http://124.222.245.5:8080` 使用 HTTP。CLI 使用该站点时逐次告警，桌面端固定显示明文连接与站点地址，HTTP 安装包在名称中标记 `test`。该默认站点仅供受控测试，无传输加密，也缺少 Web Locks 的跨标签页保护。并发刷新同一 Cookie 可能触发重放撤销。[部署配置](../../infra/single-vps/docker-compose.prod.yml)指定访问令牌有效期 5 分钟，每次签发的刷新凭据有效期 720 小时。

## 验证入口

- [IAM PostgreSQL 集成测试](../../apps/backend/services/iam/internal/infrastructure/persistence/repositories/store_integration_test.go)覆盖授权码并发兑换、签名失败回滚、独立轮换、刷新重放和交叉退出。需要已应用 IAM 基线的隔离库及 `IAM_TEST_DATABASE_URL`。
- [授权页](../../apps/frontend/apps/platform/src/pages/native-login.test.tsx)与 [Web 会话](../../apps/frontend/apps/platform/src/auth/session.test.ts)覆盖确认对象、回调限制、多标签页互斥及迟到响应。
- [原生凭据](../../packages/runtime-local/test/native-login.test.ts)、[CLI](../../apps/cli/test/platform-login.test.ts) 与 [Desktop](../../apps/desktop/test/platform-session.test.ts)覆盖并发轮换、取消、不同站点的凭据隔离、临时故障和本机连接生命周期。
