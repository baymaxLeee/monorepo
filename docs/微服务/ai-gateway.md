# AI Gateway

AI Gateway 持有模型配置、供应商密钥、授权与平台用户额度。管理和用户接口验证 Gateway 身份。内部模型调用使用独立授权，见[主体边界](../ADR/identity-and-configuration.md#模型调用的两种主体)与[路由](../../apps/backend/services/ai-gateway/internal/api/http/router.go)。

`GET /models/{providerID}` 在当前作用域读取非敏感模型能力与 ETag。`POST /models/{providerID}/responses` 要求对应的 `If-Match`。在同一配置上检查绑定、模型名、输出上限、无存储请求和允许的工具。失败不发起模型调用。具体输入限制及错误见[模型传输](../ADR/sandbox-execution-modes.md#本地推理与-provider-凭据)。

准入按物理尝试预留并在发送前捕获，成功读取用量时精确结算，异常中断按已捕获请求收口。终态前的流中断不得补成功事件。平台只保存必要的归因和用量，不保存本地会话历史。公开接口与内部授权分别测试，见[配置与流测试](../../apps/backend/services/ai-gateway/internal/api/http/models_test.go)。

[内部模型代理](../../apps/backend/services/ai-gateway/internal/application/service.go)读完普通响应后再向下游发送，最多 32 MiB。SSE 按完整事件转发，单事件含所有字段与换行最多 8 MiB。多行 `data` 合并后提取用量，发送时保留原始字节。上游超限或读取失败时，未发送正文的请求返回 502，已经开始的流直接结束，不追加错误 JSON 或成功事件。配额沿用捕获与结算规则。

本地推理的 [HTTP 请求 span](../../apps/backend/services/ai-gateway/internal/api/http/models.go) 记录四个时间点。`model.request` 表示已捕获额度、即将调用供应商，`model.headers` 表示已收到响应头，`model.first_output` 表示首次收到正文、推理内容或工具调用，`model.first_text` 表示首段非空正文。能从同一 span 读取网关总耗时，并用事件时间差区分准入、等待上游和生成。心跳、元数据和空消息不计入输出。每个事件至多一次，未到达的阶段没有事件。事件仅含固定名称与时间，不含正文、工具参数或密钥。客户端启动、渲染和公网传输耗时需在客户端另测。
