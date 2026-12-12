---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-05-codex-conversation-speed

English | [中文](2026-12-05-codex-conversation-speed.zh.md)

## Summary

Records an optional Session speed preference and its resolved request tier.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing events omit both fields and remain valid. Their next eligible request defaults to Standard. Earlier readers can read both known event types and preserve the provider and model. They do not use the additional speed fields to select a tier. The projection rebuilds its checkpoint from the existing event history.

<a id="verification"></a>
## Verification

The Agent model selection tests restore the preference and retain it across request headers and reasoning changes. The Session controller tests exercise the Remote selection. The pi-ai Codex payload tests verify SSE and WebSocket serialization and omission for an unsupported model.

<a id="dev-note"></a>
## Dev Note

None.
