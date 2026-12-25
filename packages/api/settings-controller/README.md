---
description: "Read and update browser settings, configure credential references, open settings documents, and manage OAuth sign-in without exposing stored grants."
kind: "package-reference"
---
# Settings Controller

English | [中文](README.zh.md)

## Summary

Browser configuration pages can update settings and credentials, open the settings document on the Host desktop, and list available models. The Host owner can sign in with OAuth and remove a locally stored grant for an OAuth-only flow. Reads return redacted settings and credential metadata, never stored secrets or OAuth grants.

## Table of Contents

- [Use this package](#use-this-package)
- [Configuration](#configuration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount this package as a Loader entry in a profile that serves browser configuration. It registers `ctx.remote.settings`, `ctx.remote.credentials`, and `ctx.remote.authorization` independently of provider availability. Settings and credential reference operations return a configuration error when their provider is missing. `ctx.remote.models` requires the LLM registry and the Agent default-model service. Typert registers the generated descriptors; the underlying settings and credential services remain independent of the wire protocol.

`describe(refs)` answers one map keyed by the requested names, so a settings page describing every reference its rows carry settles those rows together. It accepts at most 64 names per call, reports an invalid name or empty write value as `bad-request`, and copies each answer field by field — a provider returning more than `CredentialInfo` declares cannot widen what crosses. The view may include a provider-generated `masked` preview, never the full stored value. Valid `set(ref, value)` and `unset(ref)` calls report a provider refusal as `credential-rejected`, carrying the provider's message with only the reference in its details. Full secret values cross in this direction only: no method here returns one.

`models.catalog()` lists routable providers and models, the deployment default, reasoning options, supported speed tiers, active auxiliary tasks when the profile provides them, and per-provider failures. The Automatic preview uses the same provider listings and reports a blocked lookup separately from a fallback to the primary model. `models.initializeDefaultModel()` saves the first available account model after login when no other provider has a configured API key, and retains a saved default that names a listed account model together with its reasoning effort; credential checks use configured references independently of model availability. A provider with no available models rejects initialization with `models/provider-models-unavailable`; missing settings or credential services reject it with `models/provider-credentials-unavailable`.

`settings.describe()` returns deployment facts and every namespace under `redactSecrets: true`. `settings.update`, `settings.replace`, and `settings.mutate` expose the settings service's three write operations and return the namespace's new redacted view; stale writes use `settings-conflict` and other provider refusals use `settings-rejected`.

`settings.openSettingsDocument()` prepares the provider-owned document and opens it with the native text editor; it accepts no browser-supplied filesystem target.

Only the Host owner can call `authorization.describe(key)`, `authorization.signIn(key)`, or `authorization.signOut(key)`. Status reports whether an opaque grant is stored and whether a sign-in attempt is in progress, or returns no value if the Host cannot run OAuth for the key. Only the initiating stream receives its notices and prompts or can submit an answer or cancel that attempt. Use the in-stream cancel request to observe the Host's final outcome before reading status again; disconnecting also withdraws the attempt but cannot deliver its final outcome. If the flow has already started committing the grant, the Host waits for the write instead of aborting it. Authorization failures never carry provider diagnostics, answers, or grants.

`authorization.signOut(key)` removes only the stored grant for a registered OAuth-only flow. An absent grant needs no change. Sign-out rejects an API-key record and never removes credential references, edits settings, or revokes the grant at the issuer. The controller rejects overlapping sign-in and sign-out operations for the same key as `authorization/in-flight`. If storage fails, read sign-in status again before retrying.

-----

<a id="configuration"></a>
## Configuration

| Field | Default | Meaning |
|---|---|---|

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-api-settings-controller) is the exhaustive source for accepted fields and their JSDoc.

-----

<a id="model-experience"></a>
## Model Experience

None, as settings and credential configuration are browser and Host state and register no prompt, tool, or session event.

#### KV Cache effect

No direct effect; reading or writing these configuration values does not alter model requests already in flight.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The batch bound is fixed at 64 references and is not a deployment-configurable field.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
