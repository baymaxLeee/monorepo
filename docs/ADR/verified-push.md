# 当前决策：本地验证与受控推送

开发期间按影响范围验证。推送前复核最终差异，取得提交与推送授权。
`just push` 在启动时记录当前分支的 HEAD，只推送该提交。已暂存、未暂存和未跟踪的改动
均保留在本地，其他人或 Agent 可以继续在同一工作区编辑。
命令检查远端 main 的祖先关系和目标分支能否快进，并在推送前复核 HEAD 和远端引用。
复核时若发现引用变动，命令中止，避免误推并发产生的提交。

触发 [build-images](../../.github/workflows/build-images.yml) 时，远端对该 SHA 执行 `just ci-code`。文档和工具链变更由[同一计划](../../scripts/local-ci.mjs)先安装锁定的 Node 依赖，再运行仓库检查和技能元数据校验。混合应用变更复用这次安装。
本地需要诊断时，
`just ci-plan` 展示影响范围，`just ci` 执行检查并留下日志。排查质量、
镜像发布和部署问题时，分别核对对应 job 的结果。

命令、竞争条件和故障处理见[仓库 CLI 指南](../../scripts/README.md#local-ci-and-fast-push)。
推送边界由[实现](../../scripts/local-ci.mjs)与[临时 Git 仓库测试](../../scripts/local-ci.test.mjs)维护。
远端分支保护与凭据权限由仓库管理员配置。
