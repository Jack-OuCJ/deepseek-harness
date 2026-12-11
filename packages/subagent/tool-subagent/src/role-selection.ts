/** Stored delegation roles and live validation of their optional LLM bindings. */
import { brandString } from '@deepseek-ai/dsh-brand'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm/types'
import { SubagentRuntime } from '@deepseek-ai/dsh-subagent'
import z from '@deepseek-ai/schemastery'
import type { AllowedModelRoute } from './model-selection.ts'

/** An exact LLM route saved on a role, even after the provider stops offering it. */
export interface SubagentRoleModel extends AllowedModelRoute {
  /** Adapter-owned effort id; omission uses the adapter's default. */
  readonly reasoningEffort?: string
}

/** A user-configured delegation role. */
export interface SubagentRole {
  /** Unique slug in the settings list, including disabled roles. */
  readonly id: string
  /** Model-facing description of when to delegate to this role. */
  readonly description: string
  /** System instructions for the delegated child. */
  readonly instructions: string
  /** Whether the role can be selected for a new delegation. */
  readonly enabled: boolean
  /** Whether the child inherits permissions or is restricted to read-only operation. */
  readonly permission: 'inherit' | 'read-only'
  /** Optional LLM binding; omission inherits the parent route. */
  readonly model?: SubagentRoleModel
}

/**
 * Check the binding against the enabled allowlist, independently of catalog availability.
 * @param binding - Configured provider and model.
 * @param routes - Effective allowed routes; omission means no allowlist.
 * @returns Whether the binding is permitted.
 */
export function roleModelAllowed(binding: AllowedModelRoute, routes: readonly AllowedModelRoute[] | undefined): boolean {
  return routes === undefined || routes.some(route => route.provider === binding.provider && route.model === binding.model)
}

const SubagentRoleModelSchema: z<SubagentRoleModel> = z.object({
  provider: z.string().pattern(/\S/u).required(),
  model: z.string().pattern(/\S/u).required(),
  reasoningEffort: z.string().pattern(/\S/u),
})

/** Declarative fields are also validated by the settings editor after transport. */
export const SubagentRoleSchema: z<SubagentRole> = z.object({
  id: z.string().pattern(/^[a-z][a-z0-9-]{0,31}$/u).required(),
  description: z.string().pattern(/\S/u).max(512).required(),
  instructions: z.string().pattern(/\S/u).max(16000).required(),
  enabled: z.boolean().required(),
  permission: z.union([z.const('inherit'), z.const('read-only')]).required(),
  model: SubagentRoleModelSchema.extra('default', undefined),
})

/** Settings project this schema to clients, so it must not depend on transform callbacks. */
export const SubagentRolesSchema = z.array(SubagentRoleSchema.required()).max(32)

/** Child route override; an omitted configured effort must clear any inherited effort. */
interface ResolvedRoleModel extends AllowedModelRoute {
  readonly reasoningEffort: ReasoningEffortId | undefined
}

/**
 * Check a role's saved binding against the current allowlist and advertised catalog.
 * The local runtime validates the exact call configuration before creating the child.
 * @param role - Role selected for this delegation.
 * @param allowedRoutes - Current enabled allowlist, or undefined when the policy is off.
 * @param llm - Live catalog, if the LLM service is mounted.
 * @param signal - Optional tool-call cancellation signal.
 * @returns A candidate binding, or undefined to inherit the actual parent's model instead of the free-delegation default.
 */
export async function resolveSubagentRoleModel(
  role: SubagentRole,
  allowedRoutes: readonly AllowedModelRoute[] | undefined,
  llm: Pick<LlmRuntime, 'isModelInCatalog'> | undefined,
  signal?: AbortSignal,
): Promise<ResolvedRoleModel | undefined> {
  signal?.throwIfAborted()
  const binding = role.model
  if (binding === undefined || llm === undefined || !roleModelAllowed(binding, allowedRoutes)) return undefined
  const { provider, model, reasoningEffort } = binding
  try {
    const listed = await llm.isModelInCatalog(provider, model)
    signal?.throwIfAborted()
    if (!listed) return undefined
    return { provider, model, reasoningEffort: reasoningEffort === undefined ? undefined : brandString<ReasoningEffortId>(reasoningEffort) }
  } catch (error) {
    signal?.throwIfAborted()
    if (SubagentRuntime.isRoleModelUnavailable(error)) return undefined
    throw error
  }
}
