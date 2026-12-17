# 仓库工具与 CI

- 根 justfile 是公共 CLI。[脚本索引](README.md#agent-command-guide)按任务查。项目发现统一走 `repository.mjs` 和清单，不加包名白名单。
- 子进程用参数数组。发现和上下文命令只读，禁止执行包脚本或输出环境数据。归属不明、依赖不全时保守扩大测试范围。
- 临时仓库验证真实参数、退出码和输出，含拒绝与回退。跑 `just test tooling`、`just check-repo` 和 `just lint`。改变全套件发现或执行还须 `just test`。Node 脚本无需构建。
- 改共享脚本导入同步所有相关 CI 路径过滤。改本地 CI 计划或推送须验证代表性计划。镜像同步或国内发布先读[恢复手册](../infra/single-vps/README.md#recover-a-failed-cross-region-mirror)。
