# 部署

按目标查 [Kubernetes](k8s/overlays/prod/README.md)、[VPS 运维与恢复](single-vps/README.md#day-2-operations)或[镜像交付](../docs/ADR/container-image-delivery.md)。新增服务按[接入流程](../.agents/playbooks/new-microservice.md)同步两种部署、镜像、CI、配置、身份和探针。

- 声明 ENVIRONMENT，生产缺必要配置时拒绝启动。凭据与托管库密钥从外部注入 Secret，不写入仓库、ConfigMap、命令或日志。
- 按声明分配数据库、登录角色与环境卷，不给应用 Workflow 引导超级用户。Storage 保持 `storage` 库与角色。按工作负载核实 ServiceAccount 和权限，沙箱控制器用独立策略。
- 存活只查进程，不依赖数据库或 Redis。就绪反映依赖与排空状态。配置资源请求、限制、拓扑分布和优雅退出。
- 验证受影响的配置与部署路径。构建、镜像仓库、部署结果和健康状态分别取证。
