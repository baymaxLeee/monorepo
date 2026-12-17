# 设计系统

- `src/styles.css` 是 Platform 加载的唯一 Tailwind 主题入口。按需补 `@source`，不写应用选择器或组件自有样式。本包只依赖 ui/util，不导入 API、运行时或应用状态。
- `src/shadcn/` 跟随官方 Base Nova 的结构、属性、样式和交互，保留 Base UI 的 `render={<Element />}`。本地控件放 `src/controls/`，共享 portal 放 `src/overlays/`。通过公共导出组合无障碍与浮层能力。
- 用 `just ui-add <component> --dry-run` 查影响。对已有组件用 `just ui-add accordion --view accordion.tsx` 或 `--diff accordion.tsx` 核对[官方源](https://ui.shadcn.com/docs/cli#add)，审阅后才用 `--overwrite`。检查格式、导出和集成。
- 产品布局与交互在调用方用属性、组合或局部样式实现。仅用户明确要求改设计系统时才为单个产品改公共 API、默认值或全局样式。
- 弹窗沿用[门户分层](../../../../DESIGN.md#overlay-layering)，不透传数值层级。标准表单用 React Hook Form、Zod、Field，页面结构用 Page。
- 改公开导出、主题扫描、CSS 或浮层要跑包测试、相关消费者类型检查与 `just build platform`。
