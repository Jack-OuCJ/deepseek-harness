---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-11-subagent-role-descriptor

[English](2026-12-11-subagent-role-descriptor.md) | 中文

## 概述

可续载子智能体的描述符可保存派发时的角色指令与权限模式。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

未指定角色的派发仍写入版本 3 的描述符。指定角色的派发写入版本 4，必须包含有效角色；仅识别版本 3 的读取器无法续载。不识别该描述符的读取器拒绝续载，不会让只读子智能体以不受限的模式运行。已有版本 3 记录的解释不变。外层 Session 格式不变。

<a id="verification"></a>
## 验证

构建原生模块后运行 `corepack pnpm exec vitest run packages/subagent/tool-subagent/tests`，209 项通过。角色派发测试覆盖绑定模型、失效继承和子智能体系统指令。

<a id="dev-note"></a>
## 开发备注

无。
