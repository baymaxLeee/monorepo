# 本地 App Server

[本地宿主](../../docs/ADR/local-app-server.md)拥有身份分区、转发、worker 恢复与本地存储。CLI、Desktop 只用公开客户端，界面、Electron 和浏览器全局不进本包。

- `src/runtime/` 只注入日志、工作区、转发、插件和执行端口。复用[共享内核](../../docs/ADR/agent-runtime.md#所有权与模块边界)的循环、输入队列和审批。默认工具与策略用[产品组装层](../agent-product/src/catalog.ts)，插件由[产品层](../agent-product/src/plugin-manager.ts)统一管理，宿主只绑定获准的执行端口。工具改动同步云端和本地适配器，联验发现、进度、终态与交互。
- 保持工作区连接的等待中 Turn 保留所有者、进程句柄和日志订阅。替换尝试从持久边界恢复并开新句柄。历史在工作区外原子保存。
- 参考素材只从所选工作区或线程附件根解析。验证普通文件和 MIME 后通过媒体端口传字节。受管执行用 Seatbelt，`full-access` 按共享 disabled 配置以当前用户原生运行。两者都须在取消或父进程死亡后清理后代。Linux 和 Windows 拒绝本地执行。
- macOS 跑 `just test shared/runtime-local` 与 `just test client`，验证[双客户端](../../docs/ADR/local-session-clients.md#双客户端验收)断开与恢复。
