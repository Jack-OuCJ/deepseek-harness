# Agent Note: Custom subagent roles

Status: implemented

English | [中文](2026-12-11-custom-subagent-roles.zh.md)

## Problem

A parent that delegates the same task repeatedly must restate its instructions. Users also need a way to delegate inspection without letting the child edit files, run commands, or delegate again. Task text alone cannot enforce that restriction.

## Decision

The [role settings](../../../../packages/client/ui-settings-subagent/README.md#custom-roles) describe when the parent should select a role and what instructions the child receives. A role applies only to a fresh local spawn. The preset still supplies the base composition; the role adds a system-prompt section and can narrow tool access to read-only operations. The tool executor enforces this restriction even when the caller names a tool that is not offered to the model.

The child descriptor stores the instructions and permission mode resolved at dispatch. Cold resume uses those values, not the live role definition. The child's model uses the existing Session model-selection record; fallback at dispatch never rewrites the saved role binding.

## Alternatives considered

**Restore arbitrary `persona` and `toolFilter` overrides.** This would let callers replace preset behavior on each request and reintroduce the competing composition path removed by the [preset-owned composition decision](../../archived/simplification/2026-10-09-preset-owned-subagent-composition.md). A role adds instructions and selects one of two fixed permission modes instead.

**Ask the child to stay read-only in its prompt.** This would leave execution permissions unchanged. Tool admission rejects disallowed operations regardless of the model's response to the instructions.

**Resolve the current role by ID on resume.** This would let editing or deleting a role change the instructions or permissions of an existing child. The descriptor keeps the dispatch-time values for that child.

## Consequences

Role edits affect new delegations without changing existing children. Read-only children give up program execution, writes, and further delegation, including in presets that normally expose tools via the Code tool. A preset that replaces the entire system prompt cannot run a role unless its prompt composition changes.

[Delegation tests](../../../../packages/subagent/tool-subagent/tests/model-selection.spec.ts) pin discovery without child instructions and model fallback. [Runtime tests](../../../../packages/subagent/subagent/tests/continuation-presets.spec.ts) pin executor denial and preservation of instructions and permission after cold resume.
