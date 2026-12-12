/** Owner-only Remote access to interactive OAuth and locally stored grants. */

import type { Context } from '@deepseek-ai/cordis'
import { AuthorizationError } from '@deepseek-ai/dsh-authorization'
import type { AuthorizationService } from '@deepseek-ai/dsh-authorization'
import { parseCredentialKey } from '@deepseek-ai/dsh-credentials'
import type { CredentialKey, CredentialRecordInfo } from '@deepseek-ai/dsh-credentials'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { RemoteInvocation, RemoteStream } from '@deepseek-ai/dsh-typert-protocol'
import { relayAuthorization } from './authorization-stream.ts'
import type { AuthorizationAnswer, AuthorizationFrame, AuthorizationGrantStatus } from './types.ts'

const METHOD = 'oauth'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host owner of the `authorization` Remote namespace. */
    authorizationController: AuthorizationController
  }
}

/** Exposes each OAuth attempt only to its initiating owner stream. */
export class AuthorizationController extends TypertRemoteService {
  private readonly lifetime = new AbortController()
  private readonly attempts = new Set<Promise<void>>()
  private readonly signOuts = new Map<CredentialKey, Promise<void>>()

  /** @param ctx - Host context where the authorization service and credential provider may be mounted. */
  constructor(ctx: Context) {
    super(ctx, 'authorizationController', { namespace: 'authorization' })
    ctx.effect(() => async () => {
      this.lifetime.abort()
      await Promise.all([...this.attempts, ...this.signOuts.values()])
    }, 'authorization-controller.operations')
  }

  /**
   * Report opaque grant presence and whether this key has an attempt in progress.
   * @param key - joined credential key, in `<scope>/<id>` form.
   * @returns status, or `undefined` if OAuth for this key is unavailable.
   * @throws RemoteError for non-owners, invalid keys, or credential status failures.
   */
  @Remote
  async describe(key: string): Promise<AuthorizationGrantStatus | undefined> {
    this.ownerInvocation()
    const credentialKey = remoteCredentialKey(key)
    const credentials = this.ctx.get('credentials')
    const authorization = this.ctx.get('authorization')
    if (credentials === undefined || oauthEntry(authorization, credentialKey) === undefined) return undefined

    try {
      const record = await credentials.describeRecord(credentialKey)
      const entry = oauthEntry(authorization, credentialKey)
      if (entry === undefined) return undefined
      return { configured: record.configured && record.kind === 'grant', inFlight: entry.inFlight }
    } catch (cause) {
      throw new RemoteError('authorization/failed', 'Could not read sign-in status', {}, { cause })
    }
  }

  /**
   * Start OAuth for a credential key. Only the initiating stream can answer
   * prompts or withdraw this attempt. Once a credential commit is admitted,
   * authorization waits for storage to settle instead of aborting the write.
   * @param key - joined credential key, in `<scope>/<id>` form.
   * @param signal - lifetime of the Remote stream, including cancellation and disconnection.
   * @returns notices, prompts, prompt withdrawals, and one terminal outcome on success or cancellation.
   * @throws RemoteError for non-owners, invalid keys, unavailable or busy flows, invalid answers, or provider failures.
   */
  @Remote({ mode: 'stream' })
  async *signIn(key: string, signal: AbortSignal): RemoteStream<AuthorizationFrame, AuthorizationAnswer> {
    const invocation = this.ownerInvocation()
    const credentialKey = remoteCredentialKey(key)
    const authorization = this.ctx.get('authorization')
    if (authorization === undefined || this.ctx.get('credentials') === undefined) throw unavailable('sign-in')

    const controller = new AbortController()
    const lifetime = AbortSignal.any([signal, this.lifetime.signal, controller.signal])
    const { frames, done } = relayAuthorization(invocation.uplink(), controller, lifetime, async (interaction) => {
      if (this.signOuts.has(credentialKey)) throw busy('sign-out')
      // begin() claims the attempt synchronously, so sign-out cannot take the key between these checks.
      try {
        return await authorization.begin({ key: credentialKey, method: METHOD, interaction, signal: lifetime })
      } catch (cause) {
        if (cause instanceof AuthorizationError) {
          if (cause.code === 'ALREADY_IN_FLIGHT') throw busy('sign-in')
          if (cause.code === 'NO_FLOW' || cause.code === 'UNKNOWN_METHOD') throw unavailable('sign-in')
        }
        throw new RemoteError('authorization/failed', 'Sign-in did not complete', {}, { cause })
      }
    })

    this.attempts.add(done)
    void done.then(() => { this.attempts.delete(done) })
    try {
      yield* frames
    } finally {
      controller.abort()
      await done
    }
  }

  /**
   * Remove the locally stored grant for an OAuth-only flow. An absent grant is a no-op.
   * Does not revoke the grant at its issuer or change settings or API-key credentials.
   * Sign-in through this controller cannot start until the removal settles.
   * @param key - joined credential key, in `<scope>/<id>` form.
   * @throws RemoteError for non-owners, invalid keys, unsupported credentials, busy keys, or storage failures.
   */
  @Remote
  async signOut(key: string): Promise<void> {
    this.ownerInvocation()
    const credentialKey = remoteCredentialKey(key)
    const credentials = this.ctx.get('credentials')
    const authorization = this.ctx.get('authorization')
    if (credentials === undefined || this.lifetime.signal.aborted) throw unavailable('sign-out')
    if (this.signOuts.has(credentialKey)) throw busy('sign-out')
    requireSignOutFlow(authorization, credentialKey)

    // Reserve the key before calling the store, including while checking the record kind.
    const done = Promise.withResolvers<void>()
    this.signOuts.set(credentialKey, done.promise)
    try {
      let record: CredentialRecordInfo
      try {
        record = await credentials.describeRecord(credentialKey)
      } catch (cause) {
        throw signOutFailed(cause)
      }
      requireSignOutFlow(authorization, credentialKey)
      if (!record.configured) return
      if (record.kind !== 'grant') throw unavailable('sign-out')
      try {
        await credentials.deleteRecord(credentialKey)
      } catch (cause) {
        throw signOutFailed(cause)
      }
    } finally {
      this.signOuts.delete(credentialKey)
      done.resolve()
    }
  }

  private ownerInvocation(): RemoteInvocation {
    const invocation = this.ctx.invocation
    // An extension may grant global actions to a non-owner; it cannot grant this capability.
    if (invocation?.peer.principal.kind !== 'owner') {
      throw new RemoteError('authorization/owner-required', 'Only the owner can manage sign-in', {})
    }
    return invocation
  }
}

function remoteCredentialKey(value: string): CredentialKey {
  try {
    return parseCredentialKey(value)
  } catch (cause) {
    throw new RemoteError('gateway/bad-request', 'Invalid sign-in credential key', {}, { cause })
  }
}

function oauthEntry(service: AuthorizationService | undefined, key: CredentialKey) {
  const entry = service?.describe(key)
  return entry?.methods.some(method => method.id === METHOD) === true ? entry : undefined
}

function requireSignOutFlow(service: AuthorizationService | undefined, key: CredentialKey): void {
  const entry = oauthEntry(service, key)
  // Multi-method flows can write different kinds of record under the same key.
  if (entry === undefined || entry.methods.length !== 1) throw unavailable('sign-out')
  if (entry.inFlight) throw busy('sign-in')
}

function unavailable(operation: 'sign-in' | 'sign-out'): RemoteError<'authorization/unavailable'> {
  return new RemoteError('authorization/unavailable', `OAuth ${operation} is not available for this credential`, {})
}

function busy(operation: 'sign-in' | 'sign-out'): RemoteError<'authorization/in-flight'> {
  return new RemoteError('authorization/in-flight', `Another ${operation} is already in progress`, {})
}

function signOutFailed(cause: unknown): RemoteError<'authorization/failed'> {
  return new RemoteError('authorization/failed', 'Could not confirm sign-out. Check sign-in status before retrying.', {}, { cause })
}
