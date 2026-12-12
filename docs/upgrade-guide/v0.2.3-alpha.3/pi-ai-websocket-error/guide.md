---
kind: upgrade-guide
description: "The pi-ai adapter reports a mid-stream WebSocket transport error as TRANSPORT instead of PI_AI_ERROR."
---

# pi-ai WebSocket error classification

English | [中文](guide.zh.md)

## Change

When pi-ai reports exactly `WebSocket error` and identifies a transport failure after streaming began, new attempts record `TRANSPORT` instead of `PI_AI_ERROR`. An API rejection with the same text does not qualify. The default agent policy retries the model request within the same step. Existing Session logs keep their original codes.

## Migration

1. If you filter failures by code, match `TRANSPORT` for new occurrences and keep `PI_AI_ERROR` for historical data.
2. If you set `retryPolicy.retryableCodes` in a pi-ai provider profile, include `TRANSPORT` to retry transport failures. No change is needed for the default policy.
3. With retries enabled and budget remaining, check that the next such failure produces an `llm/retry` event with `failure.code` set to `TRANSPORT`.
