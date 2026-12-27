---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-05-title-compaction-speed

English | [中文](2026-12-05-title-compaction-speed.zh.md)

## Summary

Records the effective speed of automatic title requests and dispatched compaction requests in the existing events, including requests with image references that carry logical viewport dimensions.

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
    previous: "2026-12-16-browser-screenshot-css-viewport"
    after: "1ce6a36b08292146da1a202589de101021868edba2ae8989b1f27608e422db0d"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-16-browser-screenshot-css-viewport"
    after: "c73df4e12a2f326093113074d82f818b690cf77d0a4cffbd6efa638650ee5905"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The speed field is optional. Readers of existing V4 events can replay the title and summary without it. Older readers retain the extra request metadata and read the same title and checkpoint content. This field describes the dispatched request and does not select the speed on resume. The image coordinate space stays independent of speed.

<a id="verification"></a>
## Verification

The model-switch-compaction recorded Session replay passed with Standard on the initial request and Ultrafast on the switched request and the compaction summary. The title and compaction tests cover speed inheritance, Standard fallback and omission on models without speed support.

<a id="dev-note"></a>
## Dev Note

None.
