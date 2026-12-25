/**
 * Browser-safe configuration failures, authorization frames, and model catalog
 * values. The redacted settings views live in
 * `@deepseek-ai/dsh-settings/types`, whose Cordis event declarations already
 * register that file for the Client compilation face.
 *
 * @module @deepseek-ai/dsh-api-settings-controller/types
 */

import type { AuxiliarySlotDescriptor } from '@deepseek-ai/dsh-auxiliary-model/types'
import type { LlmModelBadge, ModelSpeed } from '@deepseek-ai/dsh-llm/types'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /**
     * Every seam refusal that is not a stale write: an unregistered or malformed
     * namespace, a read-only provider, schema validation, storage.
     */
    'settings/rejected': { readonly ns: string }
    /**
     * The stored revision moved after the caller read it. Its own outcome rather
     * than an invalid request: the caller must re-read and re-apply.
     */
    'settings/conflict': { readonly ns: string; readonly expected: number; readonly actual: number }
    /**
     * The provider refused a valid credential write, for example because the
     * stored document no longer parses. The details name only the reference,
     * never the value.
     */
    'credential/rejected': { readonly ref: string }
    /** Default-model initialization cannot inspect configured provider API keys. */
    'models/provider-credentials-unavailable': Record<string, never>
    /** The account provider lists no model to save as the default. */
    'models/provider-models-unavailable': { readonly provider: string }
    /** Only the Host owner may describe, obtain, or remove an opaque grant. */
    'authorization/owner-required': Record<string, never>
    /** The Host cannot perform the requested OAuth operation for this key. */
    'authorization/unavailable': Record<string, never>
    /** A sign-in or sign-out holds this key. This call did not interrupt it. */
    'authorization/in-flight': Record<string, never>
    /** The answer did not match an outstanding prompt or its constraints. */
    'authorization/invalid-answer': Record<string, never>
    /** Authorization or credential storage failed; providers' diagnostics are not exposed. */
    'authorization/failed': Record<string, never>
  }
}

/** Confirmation that the settings document was handed to the native editor. */
export interface SettingsDocumentOpenValue {
  readonly opened: true
}

/** One adapter-owned reasoning effort for an exact model route. */
export interface ModelReasoningEffort {
  readonly id: string
  readonly name: string
  readonly description?: string
}

/** Selectable reasoning metadata for one exact model route. */
export interface ModelReasoning {
  readonly efforts: readonly ModelReasoningEffort[]
  readonly defaultEffort?: string
}

/** One model displayed inside its provider group. */
export interface ModelCatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly reasoning?: ModelReasoning
  /** Selectable conversation speed tiers for this model. */
  readonly speeds?: readonly ModelSpeed[]
  /** Provider-authored label shown beside the name; display data only. */
  readonly badge?: LlmModelBadge
}

/** One provider and its successfully loaded model catalog. */
export interface ModelProviderGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly ModelCatalogModel[]
}

/** One provider whose model catalog lookup failed. */
export interface ModelCatalogFailure {
  readonly id: string
  readonly name: string
  readonly message: string
}

/** Exact model route saved as the deployment default. */
export interface ModelCatalogSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** Host-generation model catalog and the default used by unconfigured Sessions. */
export interface ModelCatalog {
  readonly default: ModelCatalogSelection
  /** Tasks that offer model selection in this profile. Absent without the auxiliary service. */
  readonly auxiliarySlots?: readonly AuxiliarySlotDescriptor[]
  /** Automatic selection for these listings, 'primary' for fallback, or null when discovery failed. */
  readonly auxiliaryAutomatic?: ModelCatalogSelection | 'primary' | null
  /** Provider routes with at least one currently available catalog model. */
  readonly routableProviders: readonly string[]
  readonly groups: readonly ModelProviderGroup[]
  readonly failures: readonly ModelCatalogFailure[]
}

/** Opaque grant presence and current attempt state for a key with an OAuth method. */
export interface AuthorizationGrantStatus {
  readonly configured: boolean
  readonly inFlight: boolean
}

/** One update delivered only to the owner stream that started the authorization. */
export type AuthorizationFrame =
  | { readonly kind: 'notice'; readonly message: string; readonly url?: string; readonly code?: string }
  | { readonly kind: 'prompt'; readonly sequence: number; readonly message: string; readonly prompt: 'text' | 'secret'; readonly placeholder?: string }
  | { readonly kind: 'prompt'; readonly sequence: number; readonly message: string; readonly prompt: 'select'; readonly options: readonly { readonly id: string; readonly label: string }[] }
  | { readonly kind: 'withdrawn'; readonly sequence: number }
  | { readonly kind: 'settled'; readonly status: 'authorized' | 'cancelled' }

/**
 * Withdraw this stream's attempt or answer an outstanding prompt on it.
 * Text and secret answers must contain 1–8192 UTF-8 bytes; select answers must match an offered id.
 */
export type AuthorizationAnswer =
  | { readonly kind: 'answer'; readonly sequence: number; readonly value: string }
  | { readonly kind: 'cancel' }
