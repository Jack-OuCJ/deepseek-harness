# Agent Note: DSH Codex conversation speed tier specification

Status: proposed

English | [中文](2026-12-05-codex-conversation-speed.zh.md)

## Problem

### Problem statement

The DSH conversation composer lets users select a Codex model and its reasoning effort. It has no speed control or visible indication of the speed a conversation will request. Users need to choose an accelerated tier for one conversation, see the selection before sending, and return to the same conversation without configuring it again.

## Proposal

### Solution

Add a Speed pane to the model settings at the lower right of the composer. Offer supported tiers for the selected model. Show the active selection at the lower left of the composer as soon as it changes. The first release covers the built-in `openai-codex` route and exposes all three tiers for `gpt-6.2-sol`. The same controls work with the native model picker and the Claude Style picker.

| Effective tier for the selected model | Composer indicator |
|---|---|
| Standard | No icon |
| Fast | One lightning bolt |
| Ultrafast | Two lightning bolts |

### User stories

1. As a DSH user, I want to choose a speed from the selected model's settings so I can keep model and speed controls together.
2. As a `gpt-6.2-sol` user, I want to choose Standard, Fast, or Ultrafast so I can select the speed for the current conversation.
3. As a user writing a message, I want the speed icon to update immediately so I can tell what the next request will use.
4. As a user who relies on assistive technology, I want to read the selected speed by name and operate the menu by keyboard so the icon is unnecessary for understanding the setting.
5. As a user starting several conversations, I want their speeds to stay independent so an accelerated choice in one conversation does not carry into another.
6. As a returning user, I want a reopened conversation to remember my speed so I can continue with the same preference.
7. As a user adjusting reasoning effort, I want my speed choice to stay in place so I can control each setting independently.
8. As a user switching between models that support my saved tier, I want to keep the tier so I can compare models at the same speed.
9. As a user switching to a model with no accelerated tier, I want the control and icon hidden so I only see options the model can use.
10. As a user switching from Ultrafast to a Fast-only model, I want the model to use Standard temporarily and keep my Ultrafast preference so it returns when I switch back.
11. As a user on that Fast-only model, I want to be able to select Fast explicitly so I can replace the saved preference when I mean to.
12. As a user changing speed during a response, I want the next main request to use the new tier so a tool continuation can reflect the change.
13. As a user waiting for a retry, I want the retry to keep its original tier so a change made during the request does not change that in-flight operation.
14. As a user whose conversation produces a title or compacts context, I want eligible requests to follow the conversation's speed so they use the same preference.
15. As a user delegating work to a DSH child agent, I want eligible child requests to inherit my conversation's speed so the delegation follows the selected tier.
16. As a user whose Codex account rejects a tier, I want the reason shown and my selection preserved so I can decide whether to switch to Standard and retry.
17. As a Claude Style user, I want to open the Speed pane and see the same indicator while the picker restyle is on so I can keep my preferred interface.
18. As a user opening a conversation created before this feature, I want it to load normally and use the default speed when no speed was saved.

### Implementation decisions

- **Capability.** The DSH model catalog owns the supported tiers for each provider and model. The initial entry declares Standard, Fast, and Ultrafast for built-in Codex `gpt-6.2-sol`. The installed pi-ai catalog has no speed metadata. Add other supported models only after verifying their tiers. Routes outside this rollout retain their usual request behavior.
- **Saved and effective speed.** Persist an optional conversation preference. Resolve the effective tier against the selected model at request preparation and for display. An unsupported saved tier yields Standard for an otherwise eligible model without erasing the preference. A model with no accelerated tier hides the control and icon. A deliberate speed choice replaces the saved preference. Reopening an existing conversation restores the preference. Older records remain valid without the field. The draft keeps the previously confirmed Standard default for a new standalone conversation.
- **Controls.** Extend the existing conversation model menu with an option and a detail pane. Apply a selection as soon as the action succeeds. Use named, keyboard-accessible controls and keep reasoning effort independent. The lower-left icon reflects the effective selection for the next request.
- **Request capture.** Resolve speed when each main model request is prepared. A tool continuation counts as a new request. Transport fallback and retries of a prepared request reuse its captured tier. Changing speed during a request affects subsequent requests.
- **Derived requests.** Automatic titles, context compaction, and DSH-managed subagent requests inherit the owning conversation's preference when routed to an eligible built-in Codex model. Resolve each against its own model and capture the effective speed before dispatch. Route selection and reasoning effort remain governed by each caller's existing rules.
- **Provider request.** Use the pi-ai request payload hook on the current streaming path. For eligible requests, serialize Standard as `service_tier=default`, Fast as `fast`, and Ultrafast as `ultrafast`. Apply the same tier on SSE and WebSocket. Preserve the base model ID. If Codex rejects the tier, surface the reason through the existing request error path and keep the choice. A downgrade after rejection requires a new user selection.
- **Claude Style.** DSH owns the Speed pane, indicator, persistence, and request behavior. Extend the restyled picker's general model-menu pane bridge so it can open the DSH Speed pane and return to the menu. Render the indicator through the DSH composer slot shared by both appearances.

### Testing decisions

Observe visible UI, restored conversation state, and serialized requests. Use the existing conversation-driven browser snapshots, model menu tests, session replay tests, and pi-ai mock request tests. Add narrower owner tests only for cases the integrated scenario cannot reach.

1. Open the model menu on `gpt-6.2-sol`, select each tier, and verify the lower-left indicator and accessible name. Run the flow with Claude Style enabled and disabled. Verify keyboard selection, back navigation, and a narrow composer.
2. Reopen the same conversation and create another one. Verify restoration and isolation, including when reading an older conversation with no speed field.
3. Exercise model changes with a Fast-only fixture and a no-speed model. Verify that a temporary Standard request leaves the original preference intact, and that a deliberate Fast selection replaces it.
4. Capture the request payloads for all three tiers, including SSE and WebSocket. Change speed while one request is in flight. Verify the retry keeps its captured tier and the next request after a tool result uses the new one.
5. Capture requests for an automatic title, compaction, and a DSH subagent. Verify inheritance on eligible routes, including resolution against each derived request's model.
6. Simulate an explicit tier rejection. Verify the reason appears, the chosen tier stays selected, and the adapter does not retry with Standard on its own.
7. Report live account verification separately from local acceptance. A captured request establishes what DSH sends. An actual Codex response is needed to establish the tier that served it.

### Out of scope

Additional providers, global speed defaults, separate speed defaults for auxiliary jobs, synthetic model IDs, speed controls in independent external runtimes, and provider pricing or entitlement discovery.

### Further notes

The preceding discussion confirmed Standard for new conversations and later used the phrase “Fast as the base configuration.” The draft interprets Fast as the first accelerated tier and retains Standard as the default. If that phrase was intended to set the default to Fast, update the default and its acceptance cases before implementation. The model menu and transport design work with either default.

## Alternatives considered

**Use the profile's default model settings.** The current model picker also updates the profile default. Extending that behavior to speed would carry a faster tier into unrelated conversations. Conversation-local storage keeps that choice with the conversation that requested it.

**Reset the speed when switching models.** A temporary switch would discard a choice that the conversation can still use after returning to a supported model.

**Retry automatically at Standard after a tier rejection.** Showing the rejection preserves the user's choice of whether to retry at Standard.

**Render only the native model pane.** Claude Style currently shows model-menu option rows but cannot open the host's detail panes. A general pane bridge keeps the same control available with the restyle on.

## Acceptance criteria

The seven testing scenarios cover the acceptance behavior. Verify the packaged Desktop build with `gpt-6.2-sol` and both picker appearances. Record any unverified live tier separately from the UI and request results.

## Risks

Model support and account entitlement can differ. The menu reflects tiers that DSH has verified for the model, while the provider can still refuse an individual request. Tests for a Fast-only model use a fixture until a corresponding model is verified and exposed in the catalog.
