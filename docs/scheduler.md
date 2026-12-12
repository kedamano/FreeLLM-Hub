# 调度器设计规范

## 调度流程

```
请求进入 -> 任务类型识别 -> 候选模型过滤 -> 能力匹配检查
         -> 评分排序 -> 熔断器检查 -> 限流器检查 -> 配额检查
         -> 选择最优模型 -> Provider Adapter 调用 -> 成功返回
                                                       -> 失败: 熔断记录 + 重试下个模型
```

## 评分算法

总分 = 免费加分 + 速度加分 + 能力匹配加分 + 上下文窗口加分 + 成功率加分 - 成本惩罚

### 权重配置

| 维度 | 权重 | 说明 |
|------|------|------|
| freeBonus | 30 | 按 pricing.type 给分：local=1.0, free=0.9, freemium=0.5, paid=0.1 |
| speedBonus | 15 | 延迟<200ms满分，<500ms 70%，<1000ms 40% |
| capabilityMatch | 25 | 满足必需能力的比例 |
| contextWindow | 10 | >=128K满分，>=32K 60%，>=8K 30% |
| successRate | 15 | 历史成功率 |
| costPenalty | 5 | 付费模型双倍扣分 |

## 熔断器

- **Closed**: 正常服务，允许所有请求
- **Open**: 连续 `failureThreshold` 次失败后打开，拒绝所有请求
- **Half-Open**: 经过 `resetTimeoutMs` 后进入半开，允许探测请求

默认配置：
- failureThreshold: 5
- resetTimeoutMs: 60000
- halfOpenMaxRequests: 1

## 限流器

按 `providerId:modelId` 维护 60 秒滑动窗口，默认每分钟 30 次请求 / 100,000 token，
模型自带 `rateLimits` 时以其为上限。三个方法职责严格分开：

| 方法 | 是否占用窗口 | 用途 |
|------|--------------|------|
| `check()` | 否 | 排序候选时只探测，不消耗额度 |
| `acquire()` | 是 | 真正派发请求前预扣一次请求 + 预估 token |
| `rollback()` | 释放 | 派发失败（含流式未产出首字节即失败）时撤销预扣 |
| `record()` | 调整 | 请求结束后用真实 token 数校正预估偏差 |

排序阶段全部候选都被窗口挡住时抛 `RateLimitError`（携带 `retryAfterMs`），
网关据此返回 429 + `Retry-After`，而不是把限流伪装成 502。

## 每日配额

`provider-quota:<providerId>` 以 JSON 存在 settings 表，启动时由
`hydrateQuotasFromSettings()` 载入调度器，因此配额不会因重启失效。

- 配额按 **供应商** 统计，`record()` 同时写入模型桶和供应商桶；
  查找配置时优先模型级、否则回退供应商级。
- 当日用量写入 `quota_tracking` 表，重启后自动恢复，超限后调度器直接跳过该供应商。
- 所有候选都超配额时抛 `QuotaExceededError`（429 + `Retry-After: 3600`）。
- 上限校验范围：请求 0–10,000,000，token 0–1,000,000,000，`0`/留空表示不限制。

## 任务路由

不同任务类型有不同的服务商优先级（`task_type` 由网关请求体解析后透传，
未知取值按 `general` 处理）：

| 任务类型 | 优先服务商 | 必需能力 |
|---------|-----------|---------|
| general | ollama > local > groq > google-gemini > cloudflare | chat |
| coding | ollama > groq > google-gemini > cerebras > cloudflare | chat + streaming |
| analysis | ollama > groq > google-gemini > huggingface | chat + streaming |
| creative | ollama > groq > google-gemini > cloudflare | chat |
| summarization | cloudflare > groq > ollama > google-gemini | chat |
| classification | groq > ollama > cloudflare > google-gemini | chat + json-mode |
| extraction | groq > ollama > google-gemini > cloudflare | chat + json-mode |
| translation | cloudflare > groq > ollama > google-gemini | chat |
| lightweight | ollama > cloudflare > groq > google-gemini | chat |

## 路由组（Routing Groups）

路由组借鉴开源免费模型路由项目的做法：把若干 `provider/model` 编成一个**组**，
客户端在 OpenAI `model` 字段里写 `group/<组名>`，网关在调度前先把组名解析成一个
具体的成员模型，再走既有的打分/重试链路。组里的每个成员都必须是已发现入库的模型，
因此无需客户端知道具体模型名，换池子时也只改组配置。

组定义持久化在单个设置项 `routing-groups` 里（与其他设置一样随配置档隔离），
通过管理界面或 IPC / REST 增删改；新建或更新后立即生效，无需重启网关。

### 五种选路模式

| 模式 | 取值 | 说明 |
|------|------|------|
| 智能 | `smart` | 在仍有额度的成员里，选配额窗口**最先重置**的（接下来最快"回血"的优先用） |
| 优先级 | `order` | 严格按成员顺序：第一个成员一直用，直到它当前不可服务，再顺移到下一个 |
| 轮换 | `rotate` | 按轮次轮转；同一会话**粘在**上一次应答的成员上（prompt 缓存按服务商分片，切走会丢失缓存），会话结束或成员失效后重新轮转 |
| 最闲 | `usage` | 负载均衡：选当日请求量最少的成员 |
| 最稳 | `pace` | 选配额窗口剩余时间最长的成员，优先用"跑得最久还够用"的那家 |

### 成员可用性判定

每次解析都会逐成员检查，**任一不满足即跳过该成员**（而非整组失败）：

- 成员 `provider/model` 已出现在模型目录（已发现入库）
- 该服务商处于启用状态
- 该服务商熔断器未断开
- 该模型/服务商当日配额仍可放行（`quotaManager.canProceed`，按预估 token 预检）

轮换模式的会话键由请求内容派生（首条用户消息的摘要哈希），同一会话在
`rotate` 下保持成员粘性；`Scheduler` 在会话已知失效时调用 `releaseSession()` 释放。

### 解析失败的兜底

组不存在、为空、或全部成员当前不可服务时，解析返回空。此时调度器只记录一条
`no_routing_member` 轨迹，**不直接报错**：模型名保持 `group/<名称>`，
pin 过滤自然匹配不到任何候选，调度器回落到全池打分选模型（与"未指定模型"一致）。
也就是说，路由组不可用时请求仍能被接住，只是不再保证只在组内流转。

被拒绝的成员与命中原因照常写入审计轨迹（`routing_group:<mode>:<reason>`），
可用请求审计面板排查"为什么这单走了某家"。

## 流式响应按响应体形状判定

免费网关在高负载下经常出现响应头与实际内容不一致的两种情形：以
`Content-Type: application/json` 返回完整的 SSE 帧序列，或在请求 `stream: true`
时直接返回一个完整 JSON 对象。两者都通过同一个 `Response.body` 读取，唯一可靠的
判定依据是响应体本身的形状。

适配器在开始解析前先对响应体做一次嗅探（`src/core/providers/stream-sniffer.ts`）：

- 首块字节以 `data:` 或 SSE 注释行开头 → 判定为 SSE，嗅探出的字节原样回放进
  逐帧解析循环；
- 否则把剩余字节全部读出并按 JSON 解析 → 判定为非流式完整响应，直接转换为一个
  `StreamChunk` 产出（含内容、思考、工具调用、usage 与 finish_reason），语义与
  非流式 `chat()` 完全一致。

这样既不会因 header 与内容不符而将一个实际可用的模型误判为失败、触发整轮重试或
熔断，也不会因为上游忽略 `stream: true` 而让客户端拿不到任何内容。

## 重试策略

- 最大重试次数：3
- 基础延迟：1000ms
- 退避乘数：2 (指数退避)
- 最大延迟：30,000ms
- 单次上游尝试截止时间：由网关传入的 `timeoutMs`（`REQUEST_TIMEOUT_MS`，默认 60000，
  下限 1000 / 上限 900000），每次重试都重新计时；到点映射为 `TIMEOUT` / 504 并继续回退
- 可重试错误码：RATE_LIMITED, TIMEOUT, SERVER_ERROR, ALL_FAILED, NETWORK_ERROR

## 错误语义

调度器抛出的错误由网关映射为 OpenAI 兼容响应，失败日志会记录真正的供应商而不是
`unknown`：

| 错误码 | HTTP | 说明 |
|--------|------|------|
| RATE_LIMITED | 429 | 带 `Retry-After`，日志状态记为 `rate_limited` |
| QUOTA_EXCEEDED | 429 | 每日配额耗尽，`Retry-After: 3600` |
| AUTH_FAILED | 401 | 凭证无效 |
| MODEL_NOT_FOUND | 404 | 指定的模型不存在 |
| BAD_REQUEST / INVALID_REQUEST / CONTEXT_LENGTH_EXCEEDED | 400 | 请求本身不合法 |
| TIMEOUT | 504 | 上游超时 |
| ALL_FAILED / CIRCUIT_OPEN | 503 | 无可用供应商，`Retry-After: 30` |
| NETWORK_ERROR / SERVER_ERROR / 其他上游错误 | 502 | 上游故障 |

## 配置档作用域

每日配额、启用状态、Base URL 与服务商参数都按配置档读取（`profile:<id>:<key>`），
非默认档未覆盖的项继承默认档的值。切换配置档时 `applyProfileToRuntime` 会：

1. 用新档的键重放服务商覆盖（启用/停用、Base URL、参数）；
2. 清空再按新档重建配额上限——新档没有配配额的服务商会被显式 `clearConfig`，避免沿用上一档的上限；
3. 换绑 `quota_tracking` 的持久化作用域并重载该档的当日用量。

密钥与熔断状态不参与切换：前者按服务商共享，后者按设计只活一个进程周期。

## 调度轨迹（SchedulerTrace）

`execute` / `executeStream` / `selectModel` 接受可选的 `trace` 回调，把决策过程交出来：

- `candidate.skipped` + 原因（`disabled` / `circuit_open` / `rate_limited` / `quota_exceeded` / `no_adapter` / `rate_limit_slot_taken`）
- `candidate.selected` + 评分
- `attempt.start` / `attempt.success` / `attempt.failed`（含是否还会重试）
- 流式的 `stream.started` / `stream.first_token` / `stream.failed`

网关用它写 `request_audit_events`。回调缺席时调度行为完全不变；回调抛错会被吞掉——
审计永远不能影响路由结果。
