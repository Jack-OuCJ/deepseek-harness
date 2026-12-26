/** Private Local Dev protocol shared by Electron Main and the Terminal deployment client. */
import { HarnessError } from '@deepseek-ai/dsh-error'
import { z } from 'zod'

/** Time granted to reply to a fresh challenge. */
export const DEPLOYMENT_CONSENT_MS = 10 * 60_000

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
