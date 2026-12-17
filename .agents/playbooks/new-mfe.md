# 接入微前端

在仓库根运行 `just new-mfe <name>`。按[微前端边界](../../apps/frontend/apps/AGENTS.md)对照 Admin 或 Chat 的相对路由实现。

1. **应用**　核对 workspace/catalog、TS 配置、依赖标签。`rspack.config.mjs` 的 uniqueName 与远程名一致。`src/router/index.tsx` 导出具名 routes，页面懒加载导出 Component。页面专用组件留在页面内。将脚手架的 AGENTS 换成本地状态归属、关键约束与验证入口。
2. **注册**　在 Admin 应用注册表配置以下字段，按需设 `requires_admin`。宿主动态加载，不加静态注册或 import。业务权限仍由应用与后端核验。

   | 字段 | 值 |
   | --- | --- |
   | base_path | `/platform/<name>` |
   | remote_name | 脚手架生成的 `mfe_<name>`，连字符转下划线 |
   | expose_key | `./routes` |
   | entry | `/mfe-<name>/mf-manifest.json` |

3. **联调**　选择空闲端口，更新 Procfile.dev、根 dev-urls 与相关脚本。新增接口按[契约](../../schemas/AGENTS.md)同步 OpenAPI、API 生成配置与包导出。
4. **发布**　独立镜像同步 Dockerfile、K8s 资源与 overlay，补齐单 VPS 构建、nginx 静态路由、必要的注册种子与镜像工作流。更新[微前端索引](../../docs/微前端/index.md)和对应业务说明。
5. **验证**　运行 `just install`、`just sync`、`just test frontend/<name>`、`just lint`、`just build <name>`、`just build platform` 和 `just dev`。经 Platform 验证直达、站内跳转与权限拒绝。远程开发端口只供资源加载。
