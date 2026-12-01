# GitHub Agent Benchmark 调研

调研时间：2026-12-01。热度是当日 GitHub 近似快照，只用于判断社区采用度，
不是质量评分。选择标准依次是：执行式 verifier、环境可复现、任务贴近生产、
难度仍有区分度、可固定版本，以及是否能避免依赖实时公网状态。

## 候选比较

| 集合 | GitHub 热度快照 | 擅长 | 落地成本 | 本次结论 |
|---|---:|---|---|---|
| [Terminal-Bench](https://github.com/harbor-framework/terminal-bench) + [Harbor](https://github.com/harbor-framework/harbor) | 约 1.2k / 7.5k stars | 真实终端工程、数据库、前端性能、分布式、系统、安全；容器内执行评分 | 中到高，部分题需要 GPU/Modal | **主套件**。4.1.0 有固定 release、63 道 CPU 子集和完整 task/verifier 源码 |
| [SWE-bench](https://github.com/SWE-bench/SWE-bench) | 约 6.3k stars | 真实 GitHub issue 修复和 patch 正确性 | 中；需任务镜像/数据集，UI 与在线运维覆盖弱 | 适合第二阶段做通用代码修复基线，不作为本次生产专项主套件 |
| [OSWorld](https://github.com/xlang-ai/OSWorld) | 约 3.3k stars | 真实桌面应用与跨应用 GUI 操作 | 高；需要 VM/provider image，重资源 | 适合测 computer-use，不直接测代码修复、死锁或像素实现 |
| [BrowserGym](https://github.com/ServiceNow/BrowserGym) | 约 1.4k stars | 统一接入 WebArena、VisualWebArena、WorkArena 等网页 Agent 环境 | 高；各 benchmark 仍要单独部署站点 | 适合补充浏览器操作能力，不等价于“实现 UI” |
| [VisualWebArena](https://github.com/web-arena-x/visualwebarena) | 约 490 stars | 910 个视觉网页操作任务，执行式评分 | 很高；官方环境可达约 1TB 磁盘或使用预装 AMI | 视觉理解强，但主要是操作现有网站，不是高保真前端开发 |
| [Terminal-Bench Challenges](https://github.com/harbor-framework/terminal-bench-challenges) | 新项目，约 23 stars | 数周级长程挑战：CUDA 推理引擎、Rust 编译器加速、纯 WASM renderer | 极高；最长题需 16×H100 或超大工程预算 | 作为“终极赛”保留，不适合日常回归 |

## 为什么最终选 Terminal-Bench 4.1

它是候选中唯一同时覆盖以下需求并能用同一 harness 评分的集合：

- 浏览器真实渲染下的 CLS 和 Next.js 响应性能；
- 从参考图反向恢复结构化视觉布局；
- React 表单、账本、CRM 导出的完整业务链路；
- 在线数据库切换、Kafka worker 重叠、事件时间窗口；
- WAL/MVCC/LSM 崩溃一致性与高并发可见性；
- 无源码进程的在线热替换、连接保持和性能 SLO；
- Spark 分布式算法在正确性与资源预算上的同时约束。

4.1.0 的发布说明还明确包含 verifier hardening、可复现性修复和防 reward
hacking 更新。仓库使用 Apache-2.0 许可，当前 clone 是浅克隆的完整 4.1.0
工作树，约 982MB、66 道正式任务。

## 没有混入主套件的内容

- 没把 SWE-bench、OSWorld、BrowserGym 再克隆一份：它们各自解决不同问题，
  直接堆在一起会让安装成本超过测评价值，也无法共享统一分数语义。
- 没自创一批只有文字描述的“题”：缺少隐藏 verifier 的题无法公平评分，且容易
  把实现风格误当正确性。
- 没把上游任务复制成自定义格式：复制会造成版本、镜像摘要、测试和评分逻辑漂移。
- 没跑 oracle 或打开 solution 内容来编写提示词：精选依据只使用公开题面、metadata
  与维护者给出的 difficulty/verification 说明。

## 后续扩展顺序

1. 先用当前 11 题建立自建 Agent 的稳定基线。
2. 若要评估普通 issue 修复能力，再加入 SWE-bench Verified 或 Multimodal 子集。
3. 若 Agent 有屏幕/鼠标工具，再接 BrowserGym/VisualWebArena；不要把 DOM-only 和
   screenshot-only 成绩混在一个榜单。
4. 只有当单任务可连续自治数天且预算充足，再尝试 Terminal-Bench Challenges。

## 一手资料

- [Terminal-Bench 4.1.0 release](https://github.com/harbor-framework/terminal-bench/releases/tag/v4.1.0)
- [Harbor repository](https://github.com/harbor-framework/harbor)
- [SWE-bench repository](https://github.com/SWE-bench/SWE-bench)
- [OSWorld repository](https://github.com/xlang-ai/OSWorld)
- [BrowserGym repository](https://github.com/ServiceNow/BrowserGym)
- [VisualWebArena repository](https://github.com/web-arena-x/visualwebarena)
- [Terminal-Bench Challenges repository](https://github.com/harbor-framework/terminal-bench-challenges)
