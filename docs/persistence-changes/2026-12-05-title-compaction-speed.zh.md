---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-05-title-compaction-speed

[English](2026-12-05-title-compaction-speed.md) | 中文

## 概述

在已有事件中记录自动标题请求和已分发压缩请求的实际速度档位，涵盖图像引用带有逻辑视口尺寸的请求。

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
    previous: "2026-12-16-browser-screenshot-css-viewport"
    after: "1ce6a36b08292146da1a202589de101021868edba2ae8989b1f27608e422db0d"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-16-browser-screenshot-css-viewport"
    after: "c73df4e12a2f326093113074d82f818b690cf77d0a4cffbd6efa638650ee5905"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

速度字段可选。已有 V4 事件没有该字段也能回放标题和摘要。旧读取端保留额外的请求元数据，读取相同的标题和检查点内容。该字段描述已分发的请求，不参与恢复时的速度选择。图像坐标空间与速度互不影响。

<a id="verification"></a>
## 验证

model-switch-compaction 会话录制回放通过。初始请求使用 Standard，切换后的请求和压缩摘要使用 Ultrafast。标题与压缩测试覆盖速度继承、回退到 Standard 和在不支持速度的模型上省略该字段。

<a id="dev-note"></a>
## 开发备注

无。
