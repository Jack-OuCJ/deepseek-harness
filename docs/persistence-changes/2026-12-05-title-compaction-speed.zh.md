---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-05-title-compaction-speed

[English](2026-12-05-title-compaction-speed.md) | 中文

## 概述

在现有辅助日志事件中记录自动标题和已分发压缩请求的有效速度档位。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

已有 V4 标题和压缩事件无需速度字段即可读取。旧读取端保留新增的事件数据，仍可回放相同的标题和检查点内容。速度档位是请求审计数据，不进入对话表层，也不参与恢复时的速度选择。

<a id="verification"></a>
## 验证

标题提供方、压缩和 LLM 运行时的定向 Vitest 测试通过 430 项。捕获的适配器请求和持久事件覆盖 Ultrafast 继承、仅支持 Fast 时回退 Standard，以及模型无速度能力时省略字段。

<a id="dev-note"></a>
## 开发备注

无。
