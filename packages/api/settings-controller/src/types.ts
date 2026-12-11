/**
 * Browser-safe authorization frames and failures for configuration surfaces.
 * The redacted settings views live with their seam in
 * `@deepseek-ai/dsh-settings/types`, whose Cordis event declarations already
 * register that file for the Client compilation face.
 *
 * @module @deepseek-ai/dsh-api-settings-controller/types
 */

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
    /** Only the Host owner may describe, obtain, or remove an opaque grant. */
    'authorization/owner-required': {}
    /** The Host cannot perform the requested OAuth operation for this key. */
    'authorization/unavailable': {}
    /** A sign-in or sign-out holds this key. This call did not interrupt it. */
    'authorization/in-flight': {}
    /** The answer did not match an outstanding prompt or its constraints. */
    'authorization/invalid-answer': {}
    /** Authorization or credential storage failed; providers' diagnostics are not exposed. */
    'authorization/failed': {}
  }
}

/** Confirmation that the settings document was handed to the native editor. */
export interface SettingsDocumentOpenValue {
  readonly opened: true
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
