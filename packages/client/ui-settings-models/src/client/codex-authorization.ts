/** Client operations and redacted state for the Models page's Codex sign-in. */

import type { Context } from '@deepseek-ai/cordis'
import type { AuthorizationAnswer, AuthorizationFrame, AuthorizationGrantStatus } from '@deepseek-ai/dsh-api-remotes/client'

/** Built-in provider and adapter-owned credential record addressed by this page. */
export const CODEX_PROVIDER = 'openai-codex'
const CODEX_CREDENTIAL = 'llm-pi-ai/openai-codex'

/** A read failure does not establish that the provider is signed out. */
export type CodexAuthorizationStatus =
  | { kind: 'ready'; status: AuthorizationGrantStatus }
  | { kind: 'unavailable' | 'unknown' }

/** One login attempt belongs to the editor that started it. */
export interface CodexSignIn extends AsyncIterable<AuthorizationFrame> {
  /** @param answer - the answer to this stream's current prompt. */
  send(answer: AuthorizationAnswer): void
}

/** The narrow data and actions the editor receives from the page. */
export interface CodexAuthorizationControls {
  status: CodexAuthorizationStatus
  /** @param signal - cancel on explicit withdrawal or when the editor closes. */
  start(signal: AbortSignal): CodexSignIn
  /** @returns whether the Host confirmed removal of the stored grant. */
  signOut(): Promise<boolean>
  /** Refresh the status from the Host after settlement or a failed read. */
  refresh(): Promise<void>
}

function authorizationRemote(ctx: Context): Context['remote']['authorization'] | undefined {
  return ctx.get('remote.authorization') as Context['remote']['authorization'] | undefined
}

/**
 * Read the saved-credential and concurrent-attempt status, without reading a grant.
 * @param ctx - Models plugin context with the optional Authorization Remote namespace.
 * @returns the status or why it cannot be confirmed; older Hosts yield `unavailable`.
 */
export async function describeCodexAuthorization(ctx: Context): Promise<CodexAuthorizationStatus> {
  const remote = authorizationRemote(ctx)
  if (remote === undefined) return { kind: 'unavailable' }
  const result = await remote.describe(CODEX_CREDENTIAL)
  if (!result.ok) return { kind: 'unknown' }
  return result.value === undefined ? { kind: 'unavailable' } : { kind: 'ready', status: result.value }
}

/**
 * Bind Codex credential actions to the Models page, without replaying sign-in after a disconnect.
 * @param ctx - Models plugin context with the optional Authorization Remote namespace.
 * @returns the actions if this Client has the Authorization namespace.
 */
export function bindCodexAuthorization(ctx: Context): Pick<CodexAuthorizationControls, 'start' | 'signOut'> | undefined {
  const remote = authorizationRemote(ctx)
  return remote === undefined ? undefined : {
    start: signal => remote.signIn(CODEX_CREDENTIAL, signal),
    signOut: async () => (await remote.signOut(CODEX_CREDENTIAL)).ok,
  }
}
