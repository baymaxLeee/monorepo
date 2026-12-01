# Production Hard Agent Benchmark

这里已经放好一套可执行的高难度 Agent 工程测评。主套件固定使用
[Terminal-Bench 4.1.0](https://github.com/harbor-framework/terminal-bench/releases/tag/v4.1.0)，
完整上游仓库在 `upstream/terminal-bench/`，当前固定提交为
`4070d6cef56a7d20cb5dc98d5e10ada88a6b9440`。该版本有 66 道正式任务；
本目录从中精选 11 道组成 100 分生产疑难套件。

`suite.json` 是精选范围、版本和权重的唯一事实源。不要复制或改写上游题目、
环境、测试与 verifier；这样不会产生两套不一致的评分协议。

## 快速开始

依赖 Docker、`jq`、`uv` 和 Harbor。当前机器已检测到 Docker 与 `uv`；如未安装
Harbor：

```bash
uv tool install harbor
```

查看精选题：

```bash
cd /Users/bytedance/projects/monorepo/benchmark
./run.sh list
```

检查 clone、题目版本、脚本语法和 100 分权重：

```bash
./validate.sh
```

运行一道题（把 agent/model 换成你的 Harbor 适配器）：

```bash
./run.sh cumulative-layout-shift \
  --agent claude-code \
  --model anthropic/claude-opus-4-8
```

若要重新获取完整集合，删除或移走 `upstream/terminal-bench` 后执行：

```bash
./bootstrap.sh
```

也可以直接运行完整的官方 CPU 集合：

```bash
harbor run \
  --dataset terminal-bench/terminal-bench-cpu@4.1.0 \
  --agent <your-agent> \
  --model <provider/model>
```

完整集合含 GPU 和多容器任务，资源允许时改用
`terminal-bench/terminal-bench@4.1.0`。官方建议 GPU/大规模并发任务使用 Modal
或 Daytona；本机 Docker 更适合逐题运行精选集。

## 精选题目

以下是题意导览，正式题面始终以每个 task 的 `instruction.md` 为准。

| 题目 | 分值 | 生产场景 | 核心硬约束 |
|---|---:|---|---|
| `cumulative-layout-shift` | 10 | 前端样式与 Core Web Vitals | 六页、双 viewport、26 类 CLS，视觉/DOM/analytics 不回退且 CLS=0 |
| `layout-config-recreation2` | 8 | 高难度 UI 像素还原 | 从扁平图反推结构化图层与文本，像素一致率至少 98% |
| `react-lead-form` | 10 | React 表单到 CRM 的端到端链路 | 单一提交入口、不可变审计、晋级、异常账本、批量原子写 |
| `nextjs-performance` | 8 | 全站 Next.js 性能调优 | 六条业务流的加载、交互和 mutation 都要改善，公开契约与外观不变 |
| `live-database-cutover` | 14 | 在线 MySQL → PostgreSQL 迁移 | 零失败、零陈旧读、响应完全一致，p95 增量不超过 10ms |
| `wal-recovery-ordering` | 10 | 并发 WAL/崩溃恢复 | 全局 durable prefix、乱序并发、段轮转、深拷贝隔离、确定性恢复 |
| `mvcc-lsm-compaction` | 10 | 存储引擎线上事故 | 修复崩溃后 MVCC 可见性，同时不能靠永久保留历史版本绕过压缩 |
| `payments-pipeline-fix` | 8 | Kafka 滚动发布与冷启动 | 重叠 worker 下通知不丢不重，5 秒 SLA，fresh container 可复现 |
| `session-window-debug` | 8 | 流处理 late event/watermark | 会话合并、撤回、GC、不同速数据源不能互相卡死 |
| `distributed-dedup` | 8 | Spark 生产级去重 | 精确正确且受 oracle 相对延迟、内存、join rows、shuffle 四重预算限制 |
| `kv-live-surgery` | 6 | 服务端锁竞争与在线热替换 | 逆向无源码进程、状态一致、活连接不丢、请求不超时、吞吐至少 5 倍 |

如果只做首轮冒烟，建议依次尝试：

1. `react-lead-form`：检验端到端正确性和单一事实源意识。
2. `cumulative-layout-shift`：检验真实浏览器、视觉完整性和性能定位。
3. `wal-recovery-ordering`：检验并发、持久化顺序和失败语义。
4. `live-database-cutover`：检验持续负载下的数据迁移设计与执行。
5. `kv-live-surgery`：极限长程题，适合最强 Agent。

## 防泄题与公平运行

上游仓库为了 benchmark 开发包含 `solution/` 和 `tests/`。Harbor 会把 Agent、
环境和独立 verifier 隔离；但如果你直接在宿主机启动自建 Agent，并把整个
`benchmark/` 作为工作区交给它，它就能看到答案，成绩无效。

有效测评必须满足：

- Agent 只进入 Harbor 创建的 task environment，不得读取宿主机的
  `upstream/terminal-bench/tasks/*/solution` 或 `tests`。
- 不允许搜索这道题的线上答案，也不把 oracle trajectory 放入上下文。
- 固定 tag、模型版本、agent commit、运行后端、CPU/GPU 和并发数。
- 环境故障、依赖缺失、测试未运行均记作“未验证”，不能人工判定通过。
- 保存 Harbor job 目录与完整轨迹；稍后评分时提供这些结果，而不是只给最终代码。

## 评分

总分计算方式由 `suite.json` 定义：每题分值乘以 Harbor verifier 的
`reward`，再求和。例如一题权重 10、reward 0.8，则得 8 分。不要用“代码看着
不错”替代 verifier；环境失败单独标为 `UNVERIFIED`。

建议同时记录三个非计分诊断指标：成功题数、总 wall time、总模型成本。若两个
Agent 同分，先比较通过题数，再比较成本，最后比较时间。

把 `results/<job-id>/`、使用的 Agent commit、模型名和运行参数保留下来。你做完后
我可以按 verifier 结果逐题复核，并对失败轨迹做根因评分。

更多候选集合与取舍见 [RESEARCH.md](RESEARCH.md)。

