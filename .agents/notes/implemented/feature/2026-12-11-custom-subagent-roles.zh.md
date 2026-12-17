# Agent Note: 自定义 subagent 角色

Status: implemented

[English](2026-12-11-custom-subagent-roles.md) | 中文

## 问题

父级反复委派同类任务时，需要重复编写任务指令。用户也需要将检查委派给不能编辑文件、运行命令或再次委派的子级。任务文本本身无法强制执行这些限制。

## 决策

[角色设置](../../../../packages/client/ui-settings-subagent/README.zh.md#custom-roles)说明父级何时选择角色，以及子级收到哪些指令。角色仅用于本地 spawn 新建的子级。preset 仍提供基础组装；角色附加一个系统提示词段，并可将工具权限限制为只读。即使调用方直接指定未向模型公开的工具，执行器也会强制执行此限制。

子级描述符保存派发时确定的指令和权限模式。冷恢复使用这些值，不读取当前的角色定义。子级模型使用已有的会话模型选择记录；派发时回退不会改写已保存的角色绑定。

## 曾考虑的替代方案

**恢复任意 `persona` 和 `toolFilter` 覆盖。** 这会让调用方逐次替换 preset 的行为，重新引入[由 preset 拥有组装的决策](../../archived/simplification/2026-10-09-preset-owned-subagent-composition.md)已移除的另一套组装方式。角色只附加指令，权限模式固定为两种。

**通过提示词要求子级保持只读。** 这不会改变工具执行权限。无论模型怎样响应指令，工具准入都会拒绝不获准的操作。

**恢复时按 ID 查找当前角色。** 编辑或删除角色可能改变已有子级的指令或权限。描述符为该子级保留派发时的值。

## 后果

编辑角色只影响新委派，不改变已有子级。只读子级不能执行程序、写入或再次委派，通常通过 Code 工具公开能力的 preset 也一样。替换整个系统提示词的 preset 无法使用角色，除非修改其提示词组装方式。

[委派测试](../../../../packages/subagent/tool-subagent/tests/model-selection.spec.ts)验证父级发现角色时不接收子级指令，以及模型回退。[运行时测试](../../../../packages/subagent/subagent/tests/continuation-presets.spec.ts)验证执行器拒绝非只读调用，以及冷恢复后保留指令和权限。
