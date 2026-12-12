---
kind: upgrade-guide
description: "pi-ai 1.7.0 changes built-in model availability, provider endpoints, and request defaults."
---

# pi-ai 1.7.0 provider defaults

English | [中文](guide.zh.md)

## Change

- The built-in catalog removes `openai-codex/gpt-5.5`, `openai-codex/gpt-5.3-codex-spark`, and other model entries. Saved overrides for removed entries report a missing catalog model.
- OpenAI Responses models `gpt-5.4`, `gpt-5.4-mini`, `gpt-5.4-pro`, and `gpt-5.5` now receive the current tool declarations on each request. Earlier tool-registry updates, including text attached to them, are omitted. System prompt updates still retain their position in history.
- An unrecognized OpenAI Completions gateway now receives the instruction in a `system` role by default, including for reasoning models.
- OpenCode and OpenCode Go select protocol-specific paths under `/inference` and `/inference/go`. For example, OpenAI Completions uses `/openai/v1` and Anthropic Messages uses `/anthropic`.
- Qwen Token Plan defaults move from `token-plan.*.maas.aliyuncs.com` to `token-plan.maas.qwencloudapi.com` and `token-plan.maas.qianwenaiapi.com`. Team and Individual routes prefer their own `QWEN_TOKEN_PLAN_TEAM_*` and `QWEN_TOKEN_PLAN_INDIVIDUAL_*` key variables, with the existing shared keys as fallbacks.

## Migration

1. Open Settings → Models and replace unavailable selections in profiles, presets, and affected Sessions. In `cordis.patch.yml` or preset patches, update stale `providers.<provider>.modelOverrides.<id>` entries. Select a model such as `openai-codex/gpt-5.6-sol` if you need history-based tool additions.
2. Review explicit `providers.<provider>.baseURL` and `api` overrides. Remove overrides that were only copying catalog defaults. Retain the paths and protocol required by your own gateway. Set `compat.supportsDeveloperRole: true` on an OpenAI Completions route or model when the endpoint requires the `developer` role.
3. Review Qwen Token Plan credential assignments if Team and Individual plans are configured together. Open the affected profile and verify the model with a short prompt and a tool call.

See the [configuration reference](../../../../packages/llm/llm-pi-ai/README.md) for route and model override keys.
