---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-05-title-compaction-speed

English | [中文](2026-12-05-title-compaction-speed.zh.md)

## Summary

Records the effective speed for automatic title requests and dispatched compaction requests in their existing auxiliary log events.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-05-title-compaction-speed
baseline: false
changes:
  - root: "event:compaction/summary"
    previous: "2026-12-13-compaction-summary-request-omissions"
    after: "72b3739d6d3d1f5c172fa1bc03dec36cb908e66d18a6dfbf3899ae22ff7f8a17"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-25-latest-reminder-source"
    after: "3c384d863972890b4618e06a06caceff9571b6c635a88f22e2175b984955b22b"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Existing V4 title and compaction events remain readable with no speed field. Older readers retain the additional event data and can replay the same title and checkpoint content. Speed is request audit data and does not enter the conversation surface or select a speed on resume.

<a id="verification"></a>
## Verification

The focused Vitest suites for title providers, compaction, and LLM runtime passed 430 tests. Captured adapter requests and persisted events cover Ultrafast inheritance, Standard fallback for Fast-only models, and field omission on models without speed capability.

<a id="dev-note"></a>
## Dev Note

None.
