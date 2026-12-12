---
kind: upgrade-guide
description: "pi-ai 适配器将流式响应中的 WebSocket 传输故障从 PI_AI_ERROR 改为 TRANSPORT。"
---

# pi-ai WebSocket 错误分类

[English](guide.md) | 中文

## 变更

当 pi-ai 仅返回 `WebSocket error` 且诊断信息表明流式响应开始后发生了传输故障时，新的请求尝试记录 `TRANSPORT`，不再记录 `PI_AI_ERROR`。API 拒绝请求时即使返回相同文案，也不适用此规则。默认策略下，Agent 在同一步内重试模型请求。已有的会话日志保留原错误码。

## 迁移

1. 如果按错误码筛选故障，请用 `TRANSPORT` 匹配新记录，查询历史数据时仍保留 `PI_AI_ERROR`。
2. 如果在 pi-ai 提供方配置中显式设置了 `retryPolicy.retryableCodes`，要重试传输故障，请将 `TRANSPORT` 加入列表。使用默认策略时无需修改。
3. 在已启用重试且还有剩余次数时，确认下次出现该故障后，`llm/retry` 事件的 `failure.code` 为 `TRANSPORT`。
