---
kind: upgrade-guide
description: "pi-ai 1.7.0 改变了内置模型可用性、提供方端点和请求默认值。"
---

# pi-ai 1.7.0 提供方默认值

[English](guide.md) | 中文

## 变更

- 内置目录移除了 `openai-codex/gpt-5.5`、`openai-codex/gpt-5.3-codex-spark` 等模型条目。这些条目的已保存覆盖配置会报告目录模型缺失。
- OpenAI Responses 的 `gpt-5.4`、`gpt-5.4-mini`、`gpt-5.4-pro` 和 `gpt-5.5` 现在每次都接收当前工具声明。历史工具注册更新及其中附带的文本不再发送。系统提示更新仍保留在历史中的位置。
- 无法识别的 OpenAI Completions 网关默认收到 `system` 角色指令，推理模型也遵循这个默认值。
- OpenCode 和 OpenCode Go 在 `/inference` 和 `/inference/go` 下按协议选择路径。OpenAI Completions 路径后缀为 `/openai/v1`，Anthropic Messages 路径后缀为 `/anthropic`。
- Qwen Token Plan 默认域名由 `token-plan.*.maas.aliyuncs.com` 改为 `token-plan.maas.qwencloudapi.com` 和 `token-plan.maas.qianwenaiapi.com`。团队和个人路由优先读取各自的 `QWEN_TOKEN_PLAN_TEAM_*` 和 `QWEN_TOKEN_PLAN_INDIVIDUAL_*` 密钥变量，原有共享变量继续作为后备。

## 迁移

1. 打开“设置 → 模型”，替换 profile、preset 和受影响 Session 中不可用的模型。在 `cordis.patch.yml` 或 preset patch 中更新过时的 `providers.<provider>.modelOverrides.<id>`。如果依赖在会话历史中添加工具，可选择 `openai-codex/gpt-5.6-sol` 等支持该能力的模型。
2. 检查显式的 `providers.<provider>.baseURL` 和 `api` 覆盖。若配置只是复写目录默认值，可以删除。自定义网关应保留其实际使用的路径和协议。需要 `developer` 角色的 Completions 路由或模型可以设置 `compat.supportsDeveloperRole: true`。
3. 同时配置 Qwen Token Plan 团队和个人计划时，核对凭据分配。打开受影响的 profile，用简短提示和一次工具调用验证模型。

路由和模型配置键见[配置参考](../../../../packages/llm/llm-pi-ai/README.zh.md)。
