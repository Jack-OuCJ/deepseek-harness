/**
 * Records versioned child identity before publication. Persist explicit fields only. Cold resume requires
 * the live tree root and honors the header depth and historical composition. Current model choice comes
 * from selection events. On resume, the route supplies its default output budget.
 * @see [Subagent](../../../../docs/subsystems/subagent.md)
 * @module @deepseek-ai/dsh-subagent/descriptor
 */

import { z } from 'zod'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { ToolRestriction } from '@deepseek-ai/dsh-tools'
import { SubagentError } from './error.ts'
import type { SubagentRoleOverlay } from './types.ts'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Durable identity and lifecycle mode of a session-backed subagent child,
     * appended once when the child is established, before its first
     * request. Historical continuable records may also carry their initial
     * composition. Log-only: it carries no `surfaceOp`, never enters
     * model history, and survives compaction.
     */
    'subagent/descriptor': SubagentDescriptorData
  }
}

/**
 * Descriptor version for children without a role or bound directory; also supported by older
 * readers. Supporting a new composition input requires a distinct version.
 */
export const SUBAGENT_DESCRIPTOR_VERSION = 3

/** Descriptor version for children that must reapply a role before resuming. */
const ROLE_DESCRIPTOR_VERSION = 4

/** Descriptor version that requires the runtime to revalidate the child's bound directory. */
export const DIRECTORY_DESCRIPTOR_VERSION = 5

/** Fields shared by every supported `subagent/descriptor` payload. */
interface SubagentDescriptorBase {
  /** Descriptor format version ({@link SUBAGENT_DESCRIPTOR_VERSION}). */
  readonly version: number
  /** Whether the child is a terminal one-shot run or a resumable conversation. */
  readonly mode: 'one-shot' | 'continuable'
  /** The `ctx.subagents` provider name that established the child. */
  readonly provider: string
}

/** A session-backed subagent that cannot be cold-resumed after its run. */
export interface OneShotSubagentDescriptorData extends SubagentDescriptorBase {
  readonly mode: 'one-shot'
  /**
   * The initial delegation's short `description`, kept as the child's durable
   * creation label so enumeration can identify the conversation without
   * replaying parent tool results or exposing the child prompt.
   */
  readonly label?: string
}

/**
 * A session-backed subagent that supports cold resume. Current writers record
 * identity and any role; the remaining composition fields are historical.
 */
export interface ContinuableSubagentDescriptorData extends SubagentDescriptorBase {
  readonly mode: 'continuable'
  /** The initial delegation's short `description`, used for durable enumeration. */
  readonly label: string
  /** Required in version 4, optional in version 5, and absent in version 3; reapplied on cold resume. */
  readonly role?: SubagentRoleOverlay
  /** Resolved child `agentOptions.provider`, when one was declared. */
  readonly agentProvider?: string
  /** Resolved child `agentOptions.model`, when one was declared. */
  readonly agentModel?: string
  /** Resolved child `agentOptions.reasoningEffort`, when one was declared. */
  readonly agentReasoningEffort?: ReasoningEffortId
  /** Per-child persona that shadows the deployment persona on resume. */
  readonly persona?: string
  /** Child tool scoping reapplied on resume. */
  readonly toolFilter?: ToolRestriction
}

/** The supported durable subagent identity and optional continuation composition. */
export type SubagentDescriptorData =
  | OneShotSubagentDescriptorData
  | ContinuableSubagentDescriptorData

/** Continuable identity and role fields before the writer stamps their format version. */
export type ContinuableSubagentDescriptorInput = Pick<ContinuableSubagentDescriptorData, 'mode' | 'provider' | 'label' | 'role'>

const toolFilterSchema = z.strictObject({
  allow: z.array(z.string()).exactOptional(),
  deny: z.array(z.string()).exactOptional(),
}).refine(filter => filter.allow !== undefined || filter.deny !== undefined)

const roleSchema = z.strictObject({
  instructions: z.string(),
  permission: z.enum(['inherit', 'read-only']),
})

const roleDescriptorSchema = z.strictObject({
  version: z.literal(ROLE_DESCRIPTOR_VERSION),
  mode: z.literal('continuable'),
  provider: z.string(),
  label: z.string(),
  role: roleSchema,
})

const directoryDescriptorSchema = roleDescriptorSchema.extend({
  version: z.literal(DIRECTORY_DESCRIPTOR_VERSION),
  role: roleSchema.exactOptional(),
})

const descriptorSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    version: z.literal(SUBAGENT_DESCRIPTOR_VERSION),
    mode: z.literal('one-shot'),
    provider: z.string(),
    label: z.string().exactOptional(),
  }),
  z.strictObject({
    version: z.literal(SUBAGENT_DESCRIPTOR_VERSION),
    mode: z.literal('continuable'),
    provider: z.string(),
    label: z.string(),
    agentProvider: z.string().exactOptional(),
    agentModel: z.string().exactOptional(),
    agentReasoningEffort: z.string().transform(brandString<ReasoningEffortId>).exactOptional(),
    persona: z.string().exactOptional(),
    toolFilter: toolFilterSchema.exactOptional(),
  }),
])

type ParsedSubagentDescriptor =
  | z.infer<typeof descriptorSchema>
  | z.infer<typeof roleDescriptorSchema>
  | z.infer<typeof directoryDescriptorSchema>

const descriptorSchemas = new Map<number, z.ZodType<ParsedSubagentDescriptor>>([
  [SUBAGENT_DESCRIPTOR_VERSION, descriptorSchema],
  [ROLE_DESCRIPTOR_VERSION, roleDescriptorSchema],
  [DIRECTORY_DESCRIPTOR_VERSION, directoryDescriptorSchema],
])

/** Unknown fields take priority over malformed values within the same object. */
function descriptorProblem(version: number, issues: readonly z.core.$ZodIssue[]): string {
  const first = issues.reduce((earlier, issue) => {
    if (issue.code === 'unrecognized_keys' && (!issue.path.length || earlier.path[0] === issue.path[0])) return issue
    return earlier
  })
  const [field, key] = first.path
  if (first.code === 'unrecognized_keys') return `${String(field ?? 'payload')} has unknown field "${first.keys[0]}"`
  if (field === 'mode') {
    if (version === DIRECTORY_DESCRIPTOR_VERSION) return 'with a bound directory must be continuable'
    if (version === ROLE_DESCRIPTOR_VERSION) return 'with a role must be continuable'
    return 'mode must be "one-shot" or "continuable"'
  }
  if (field === 'role') {
    if (key === 'instructions') return 'role.instructions must be a string'
    if (key === 'permission') return 'role.permission must be "inherit" or "read-only"'
    return 'role must be an object'
  }
  if (field !== 'toolFilter') return `${String(field)} must be a string`
  if (key !== undefined) return `toolFilter.${String(key)} must be an array of strings`
  return first.code === 'custom' ? 'toolFilter must declare allow and/or deny' : 'toolFilter must be an object'
}

/** Unsupported versions may have a different schema and must remain unclassified. */
function parseSubagentDescriptor(value: unknown): ParsedSubagentDescriptor | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new SubagentError('persisted subagent descriptor payload must be an object', 'NOT_RESUMABLE')
  }
  if (!('version' in value) || typeof value.version !== 'number') {
    throw new SubagentError('persisted subagent descriptor version must be a number', 'NOT_RESUMABLE')
  }
  const schema = descriptorSchemas.get(value.version)
  if (schema === undefined) return undefined
  const result = schema.safeParse(value)
  if (!result.success) {
    throw new SubagentError(`persisted subagent descriptor ${descriptorProblem(value.version, result.error.issues)}`, 'NOT_RESUMABLE')
  }
  return result.data
}

/**
 * Snapshot the continuable child identity and its resolved role, when selected.
 * @param input - continuable identity and optional trusted role.
 * @param boundDirectory - whether resuming the child requires revalidating its working directory.
 * @returns the versioned continuable descriptor payload.
 */
export function snapshotSubagentDescriptor(
  input: ContinuableSubagentDescriptorInput,
  boundDirectory = false,
): ContinuableSubagentDescriptorData {
  let version = SUBAGENT_DESCRIPTOR_VERSION
  if (boundDirectory) version = DIRECTORY_DESCRIPTOR_VERSION
  else if (input.role !== undefined) version = ROLE_DESCRIPTOR_VERSION
  return {
    version,
    mode: input.mode,
    provider: input.provider,
    label: input.label,
    ...input.role === undefined ? {} : {
      role: Object.freeze({ instructions: input.role.instructions, permission: input.role.permission }),
    },
  }
}

/**
 * Fold a persisted child log to its supported descriptor. The first
 * `subagent/descriptor` event is authoritative — the establishing provider
 * appends exactly one, so a later same-type event cannot rewrite the declared
 * composition.
 * @param events - the loaded child session events.
 * @returns the descriptor, or `undefined` when the log has none or its version is unsupported.
 * @throws {SubagentError} NOT_RESUMABLE for a missing or invalid version field
 *   or a malformed supported payload.
 */
export function foldSubagentDescriptor(events: readonly SessionEvent[]): SubagentDescriptorData | undefined {
  const event = events.find(
    (candidate): candidate is SessionEvent<'subagent/descriptor'> => candidate.type === 'subagent/descriptor',
  )
  if (event === undefined) return undefined
  return parseSubagentDescriptor(event.data)
}
