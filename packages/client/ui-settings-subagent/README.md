---
description: "Configure delegation limits, model choices, and custom subagent roles on the dsh web client's Subagent plugin page."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-settings-subagent

English | [中文](README.zh.md)

## Summary

Open **Plugins** in the sidebar and select **Subagent** in the Official group to set delegation limits, a default subagent model, and the models agents may choose for their subagents. Use the same page to define custom roles for repeated tasks. The page shows only the sections the Host serves and saves them from one form.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

**Limits** holds **Maximum recursion depth** and **Subagent parallelism limit** side by side, stacking on narrow screens; the information button beside each label discloses its rule — a two-row depth example, and the count that capacity bounds — and a draft that is not a whole number in range blocks the save and says so under the field. Depth yields to a tool's own maximum; capacity counts every live subagent under one main agent across all levels, the main agent excluded.

**Model selection** starts with **Default Subagent model**. This default applies when an agent delegates without choosing a role or model. A delegation tool with its own default model keeps it. **Same as parent agent** clears the choice, and a saved route no adapter advertises stays selectable under **Saved but currently unavailable**. The section then stages its permission switch and the exact adapter routes together. Enabling requires at least one selected route; disabling keeps the selected routes for later. Routes the Host stored but no adapter advertises stay listed under **Saved but currently unavailable** and remain removable; a provider that failed to load is reported without hiding the others, and a failed load offers **Retry** in the default model menu regardless of the permission switch. Retrying in the menu keeps it open with a spinner in place of **Retry** for at least 800 ms.

One **Save** applies pending changes. Custom roles and model settings are saved together in one Host update. Limits are saved separately; a failure in one update does not undo the other. If the Host revision changes before the model settings and roles are saved, the page reports a conflict instead of overwriting the newer values. Leaving the page discards unsaved changes.

<a id="custom-roles"></a>
### Custom roles

Choose **Add role** to create a role. A fresh configuration has no built-in roles. A role needs a unique ID of 1–32 lowercase letters, digits, or hyphens, starting with a letter.

Use the delegation description to tell the parent agent when to select the role. Use the system instructions to tell the child how to do its task. You can edit, enable, disable, or delete a role before saving.

Choose whether a role inherits the parent's model or binds to a specific provider and model. For a bound model you can also choose a reasoning effort. An enabled model allowlist limits the choices. If a saved binding is no longer allowed or its model or effort becomes unavailable, the editor keeps it and shows a warning. See the [dispatch rules](../../subagent/tool-subagent/README.md#selecting-a-role) for the fallback.

Choose inherited permissions for ordinary delegation, or choose read-only to limit the child to [approved read-only tools](../../subagent/subagent/README.md#child-roles).

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The Host's empty `apply` gives the Loader a row for the browser module. The browser binds both namespaces through `ctx.configForms.get`. `SubagentLimitsCardController` stages safe whole numbers at or above each field's minimum in the shared `SettingsFormModel`. `SubagentModelSelectionCardController` saves the model fields and roles through one revision-fenced `mutate` (clearing the default route unsets it). When the form is ready, it joins stored routes with `remote.models.catalog()`. It reloads the catalog on `llm/adapters-updated` and `settings/document-updated` and discards drafts on connection reset. `subagentCardFace` combines both controllers for `SubagentCard` in the shared `SettingsForm`. Saving validates both sections and writes only those with changes. `ctx.configForms.whileServed` watches both namespaces for registration in the Plugins page's `plugins.item` slot.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [ui-plugin-manager](../ui-plugin-manager/README.md) — the Plugins page and the `plugins.item` slot the page registers into.
- [ui-settings](../ui-settings/README.md) — the settings scope and the served-namespace watch the page rides.
- [ui-primitives](../ui-primitives/README.md) — the settings form model and fields the limits section renders.
- [tool-subagent](../../subagent/tool-subagent/README.md) — the delegation tools that register both namespaces.

-----

<a id="model-experience"></a>
## Model Experience

None, as the package is a browser-side settings surface that registers no model surface.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Clearing the default restores the deployment value** — **Same as parent agent** removes the user override; a composition that sets its own `defaultModel` falls back to that route, which the page reports as a failed save.
- **The catalogue re-reads on three signals only** — adapter changes, document commits, and reconnects; a provider that starts advertising without any of them shows up on the next of those or on **Retry**.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
