---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-11-subagent-role-descriptor

English | [中文](2026-12-11-subagent-role-descriptor.zh.md)

## Summary

Continuable child descriptors can snapshot the instructions and permission mode of the selected role.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-11-subagent-role-descriptor
baseline: false
changes:
  - root: "event:subagent/descriptor"
    previous: "2026-09-11-initial"
    after: "b97ee73c862a7a1142616769cc39f56341d5b1f5fff2f1d12ba90f2550ea572b"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Unconfigured delegations still write descriptor version 3. Role delegations write descriptor version 4, which requires a valid role and cannot be resumed by readers that recognize only version 3. A reader that does not recognize the descriptor refuses continuation rather than treating the child as unrestricted. Existing version 3 records keep their original interpretation. The enclosing Session format remains unchanged.

<a id="verification"></a>
## Verification

`corepack pnpm exec vitest run packages/subagent/tool-subagent/tests`: 209 tests passed after building the native addon. The role dispatch tests cover bound routes, inherited fallback, and child system instructions.

<a id="dev-note"></a>
## Dev Note

None.
