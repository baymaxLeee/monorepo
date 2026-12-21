# Desktop

Electron 只承载现有 Platform，产品界面归 Web 应用。按[客户端边界](../../docs/ADR/client-resource-boundaries.md#代码所有权)维护主进程、preload 与渲染进程。

- 发行包从 `app://platform` 提供静态产物，仅同源 `/api/*` 转给固定 Gateway。渲染进程无通用 Node、HTTP 或文件系统能力。
- 校验 IPC 发送者、frame、来源与载荷。只有授权的原生目录选择可授予工作区。本机插件随 worker 发布，渲染层不能导入或指定插件。
- 仅用 `@repo/runtime-local` 公开客户端，禁直接导入内核。释放连接不能停掉其他客户端。凭据、云会话、上传归各平台服务。
- 按改动跑 `just test client/desktop`、`just build desktop`、`just app`、`just desktop-package`。原生集成需 macOS。签名、公证和生产模型连通性单独验。
