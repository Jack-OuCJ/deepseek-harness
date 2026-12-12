---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-05-codex-conversation-speed

[English](2026-12-05-codex-conversation-speed.md) | 中文

## 概述

记录可选的会话速度偏好以及解析后的请求档位。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-05-codex-conversation-speed
baseline: false
changes:
  - root: "event:model/selection"
    previous: "2026-09-11-initial"
    after: "e2c5bc7c118482c0c61c3ed8b0edd4c1f9d0ab45ea124feecabb9f9c2f4e544c"
    decision: same-version
  - root: "event:request/header"
    previous: "2026-09-16-session-format-v4"
    after: "b86d0f3caca877dab31989e6b0a585947b390125b68670951e39e7d1115cba49"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

已有事件省略这两个字段，仍然有效。其下一次符合条件的请求默认使用标准档。旧版读取器仍可读取两种已知事件并保留提供方和模型，不使用新增字段选择档位。投影通过现有事件历史重建检查点。

<a id="verification"></a>
## 验证

Agent 模型选择测试验证恢复速度偏好，并在请求头和推理强度变化时保留。Session 控制器测试覆盖 Remote 选择操作。pi-ai Codex 请求测试验证 SSE 和 WebSocket 序列化，并检查不支持的模型省略档位。

<a id="dev-note"></a>
## 开发备注

无。
