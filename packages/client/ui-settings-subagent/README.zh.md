---
description: "在 dsh Web 客户端的子智能体插件页配置委派限制、模型选择和自定义角色。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-settings-subagent

[English](README.md) | 中文

## 概述

在侧栏打开**插件**，在官方分组里选择**子智能体**，即可设置委派限制、子智能体默认模型，以及 Agent 可以为子智能体选择的模型。也可在此为常见任务定义自定义角色。页面只显示 Host 提供的部分，并通过一个表单保存。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

**运行限制**把**最大递归深度**和**子智能体并行数量上限**并排放置，窄屏时上下堆叠；每个标签旁的信息按钮展开它的规则——深度是一张两行示例表，容量是计数口径——填了不在范围内的整数会阻止保存并在字段下说明。深度让位于工具自己的上限；容量统计同一主 Agent 下所有层级存活的子智能体，主 Agent 不计入。

**模型选择**以**子智能体默认模型**开头。Agent 委派时未指定角色或模型，才使用该默认值。自带默认模型的委派工具仍使用自己的模型。**与父 Agent 相同**清除该选择；没有适配器公布的已保存路由仍可在**已保存但当前不可用**下选中。随后该部分把权限开关和精确的适配器路由一起暂存。开启时至少要选一条路由；关闭会保留已选路由以备后用。Host 已存储但没有适配器公布的路由留在**已保存但当前不可用**分组里并且仍可移除；加载失败的提供方会被报告而不隐藏其他提供方，加载失败时，默认模型菜单底部提供**重试**，点击后菜单保持展开，重试文字原位切换为至少显示 800 毫秒的加载动画。开启模型多选后，仍在同一菜单中重试。

点击**保存**提交待保存的更改。自定义角色与模型设置在同一次 Host 更新中保存。运行限制单独保存；一次更新失败不会撤销另一次。如果保存模型设置和角色前 Host 修订号已变化，页面会报告冲突，不覆盖较新的值。离开页面会丢弃未保存的更改。

<a id="custom-roles"></a>
### 自定义角色

点击**添加角色**创建角色。初始配置没有内置角色。角色 ID 必须唯一，由 1–32 个小写字母、数字或连字符组成，并以字母开头。

场景描述告诉父 Agent 何时选择该角色。系统指令告诉子级怎样完成任务。保存前可以编辑、启用、停用或删除角色。

角色可沿用父级模型，也可绑定指定提供方的模型。绑定后可选推理强度。启用模型白名单时，只能从白名单中选择。如果已保存的绑定不再获准，或其模型或推理强度不可用，编辑器会保留绑定并提示。回退方式见[派发规则](../../subagent/tool-subagent/README.zh.md#selecting-a-role)。

选择继承权限可沿用常规委派方式。选择只读时，子级只能使用[获准的只读工具](../../subagent/subagent/README.zh.md#child-roles)。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

宿主通过空的 `apply` 为浏览器模块提供一条 Loader 注册记录。浏览器端通过 `ctx.configForms.get` 分别绑定两个命名空间。`SubagentLimitsCardController` 用共享的 `SettingsFormModel` 暂存运行限制，只接受不低于各字段下限的安全整数。`SubagentModelSelectionCardController` 用一次检查修订号的 `mutate` 保存模型字段和角色（清除默认路由即取消设置该字段）。表单就绪后，它将已存储的路由与 `remote.models.catalog()` 返回的目录合并。在 `llm/adapters-updated` 与 `settings/document-updated` 时重新加载目录，连接重置时丢弃草稿。`subagentCardFace` 组合两个控制器，供共享 `SettingsForm` 中的 `SubagentCard` 使用。保存时校验两部分，只写入有改动的部分。页面通过 `ctx.configForms.whileServed` 监视两个命名空间，注册到插件页的 `plugins.item` slot。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [ui-plugin-manager](../ui-plugin-manager/README.zh.md)——插件页以及本页注册进去的 `plugins.item` slot。
- [ui-settings](../ui-settings/README.zh.md)——本页依赖的设置 scope 与"命名空间被服务期间"的监视。
- [ui-primitives](../ui-primitives/README.zh.md)——运行限制部分渲染的设置表单模型与字段。
- [tool-subagent](../../subagent/tool-subagent/README.zh.md)——注册这两个命名空间的委派工具。

-----

<a id="model-experience"></a>
## 模型体验

无，本包是浏览器侧的设置界面，不注册任何模型面。

#### KV 缓存影响

无；本包既不组装也不发送提供方请求。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **清除默认值会恢复部署值**——**与父 Agent 相同**会移除用户覆盖值；自行设置了 `defaultModel` 的组合会回落到该路由，页面会将其报告为保存失败。
- **目录只在三种信号下重读**——适配器变化、文档提交和重连；在这三者之外开始公布模型的提供方，要等下一次信号或点击**重试**才会出现。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
