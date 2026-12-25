---
description: "读取和更新浏览器设置、配置凭据引用、打开设置文档，并管理 OAuth 登录而不暴露已保存的授权凭据。"
kind: "package-reference"
---
# Settings Controller

[English](README.md) | 中文

## 概述

浏览器配置页可以更新设置和凭据、在 Host 桌面打开设置文档，并列出可用模型。Host 所有者可以使用 OAuth 登录，也可以移除仅支持 OAuth 的流程保存在本地的授权凭据。读取操作返回脱敏后的设置和凭据元数据，不会返回已保存的机密值或 OAuth 授权凭据。

## 目录

- [使用本包](#use-this-package)
- [配置](#configuration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

请把本包作为 Loader 条目挂载到提供浏览器配置的 profile 中。它注册 `ctx.remote.settings`、`ctx.remote.credentials` 和 `ctx.remote.authorization` 命名空间，不依赖提供方是否可用。缺少提供方时，设置与凭据引用操作返回配置错误。`ctx.remote.models` 依赖 LLM 注册表与 Agent 默认模型服务。Typert 注册生成的描述符，底层设置与凭据服务不依赖通信协议。

`describe(refs)` 以请求的名字为键返回一份 map，因此设置页描述其各行携带的全部引用时，这些行会一起落定。单次调用最多接受 64 个名字，无效名字或空写入值报告为 `bad-request`，并逐字段复制每个答案——提供方返回超出 `CredentialInfo` 声明的内容也无法扩大跨越 wire 的字段。视图可包含提供方生成的 `masked` 预览，不包含完整的已保存值。有效的 `set(ref, value)` 与 `unset(ref)` 调用把提供方拒绝报告为 `credential-rejected`，携带提供方的消息，details 中只有该引用。完整机密值只在这个方向跨越 wire：这里没有任何方法会返回它。

`models.catalog()` 返回可用的提供方和模型、默认选择、推理强度、支持的速度档位、配置档提供的活跃辅助任务以及各提供方的独立失败。自动选择预览复用同一份提供方列表，并区分查询失败和回退到主模型。`models.initializeDefaultModel()` 在账号登录后、其他提供方均未配置 API key 时，将第一个可用账号模型保存为默认模型，已保存的默认模型若是账号目录仍列出的模型，则连同其推理强度一并保留；凭据检查使用已配置的引用，不依赖模型是否可用。提供方没有可用模型时，初始化以 `models/provider-models-unavailable` 拒绝；缺少 settings 或凭据服务时，以 `models/provider-credentials-unavailable` 拒绝。

`settings.describe()` 返回部署信息，以及在 `redactSecrets: true` 下读取的所有 namespace。`settings.update`、`settings.replace` 与 `settings.mutate` 暴露 settings 服务的三种写入操作，并返回该 namespace 的新脱敏视图；陈旧写入使用 `settings-conflict`，其他提供方拒绝使用 `settings-rejected`。

`settings.openSettingsDocument()` 准备提供方持有的文档，并用原生文本编辑器打开；该方法不接受浏览器提供的文件系统目标。

只有 Host 所有者可调用 `authorization.describe(key)`、`authorization.signIn(key)` 或 `authorization.signOut(key)`。状态会报告是否存有不透明的授权凭据、是否有正在进行的登录；如果 Host 无法为该键运行 OAuth，则不返回值。只有发起授权的流能接收通知和提问、提交答案或取消本次授权。要等到 Host 返回最终结果再重新读取状态，请在流中发送取消请求；断开连接也会撤回授权，但无法接收最终结果。如果流程已开始提交授权凭据，Host 会等待写入，不会中止写入。授权失败不会返回提供方诊断、答案或授权凭据。

`authorization.signOut(key)` 只移除已注册且仅支持 OAuth 的流程保存的授权凭据。如果没有保存授权凭据，无需更改。退出登录会拒绝删除 API 密钥记录，不会移除凭据引用、修改设置，也不会向签发方撤销授权。控制器拒绝同一键上重叠的登录和退出登录操作，并返回 `authorization/in-flight`。如果存储操作失败，请重新读取登录状态后再重试。

-----

<a id="configuration"></a>
## 配置

| 字段 | 默认值 | 含义 |
|---|---|---|

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-api-settings-controller)是所有受支持字段及其 JSDoc 的完整来源。

-----

<a id="model-experience"></a>
## 模型体验

无，因为 settings 与凭据配置属于浏览器和 Host 状态，并且不注册提示词、工具或会话事件。

#### KV Cache 影响

无直接影响；读取或写入这些配置值不会改变已经在途的模型请求。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 批量上限固定为 64 个引用，不是可按部署配置的字段。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
