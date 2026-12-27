/** Private Local Dev protocol shared by Electron Main and the macOS deployment assistant. */
import { HarnessError } from '@deepseek-ai/dsh-error'
import { z } from 'zod'

/** Time granted to reply to a fresh challenge. */
export const DEPLOYMENT_CONSENT_MS = 10 * 60_000

/** A check runs against the live Host without waiting for human input. */
export const DEPLOYMENT_CHECK_MS = 10_000

/** The issuing Host verifies both fields; a valid format alone grants nothing. */
export const deploymentGrant = z.strictObject({
  token: z.string().regex(/^[a-f0-9]{64}$/u),
  operation: z.string().regex(/^(?:restart|app:[a-f0-9]{40}|plugin:[a-z0-9][a-z0-9-]{0,63}:[a-f0-9]{40})$/u),
})

/** One automatic handoff to the existing local deployment command. */
export type DeploymentGrant = z.infer<typeof deploymentGrant>

const pluginVerification = z.strictObject({
  type: z.literal('verify-plugin'),
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u),
  directory: z.string().regex(/^\/[^\p{Cc}]+$/u),
  version: z.string().regex(/^[^\p{Cc}]+$/u),
})

/** Host checks share the private socket but only an automatic grant can authorize a quit. */
export const deploymentChecks = [deploymentGrant.extend({ type: z.literal('automatic') }), pluginVerification] as const

/** Validated socket request sent to the Host over its private IPC channel. */
export type DeploymentCheck = z.infer<(typeof deploymentChecks)[number]>

/** Commit and bundle identity bound to one approval. */
export const deploymentTarget = z.strictObject({
  commit: z.string().regex(/^[a-f0-9]{40}$/u), digest: z.string().regex(/^[a-f0-9]{64}$/u),
})

/**
 * @param target - The exact build awaiting approval.
 * @param nonce - A fresh 128-bit lowercase hexadecimal challenge suffix.
 * @returns The only direct chat reply that authorizes this request.
 */
export function deploymentPhrase(target: z.infer<typeof deploymentTarget>, nonce: string): string {
  z.string().regex(/^[a-f0-9]{32}$/u).parse(nonce)
  return `确认退出并部署 Local Dev ${target.commit} ${target.digest} ${nonce}`
}

/** Stable error identity and a diagnostic safe to print outside the originating process. */
export const deploymentErrorFields = z.object({
  name: z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/u),
  code: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/u),
  message: z.string().min(1).max(512).regex(/^[^\p{Cc}]+$/u),
})

/**
 * @param fields - Validated error received over the Host or deployment channel.
 * @returns A typed failure retaining the sender's name and code.
 */
export function restoreDeploymentError(fields: z.infer<typeof deploymentErrorFields>): HarnessError {
  const error = new HarnessError(fields.message, fields.code)
  error.name = fields.name
  return error
}
