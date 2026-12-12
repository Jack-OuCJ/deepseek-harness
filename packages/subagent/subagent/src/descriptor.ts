/**
 * The durable subagent-child descriptor: the versioned, model-hidden
 * `subagent/descriptor` session event that identifies every session-backed
 * subagent, including historical one-shot records. The manager appends each
 * continuable child's descriptor during unpublished setup. Current records
 * contain identity fields, any trusted role overlay, and whether the original directory is bound; model choices belong
 * to the child's own `model/selection` events. Historical continuable records
 * may also carry an initial route, persona, and tool restriction.
 *
 * The descriptor deliberately snapshots explicit fields rather than the
 * merge-extensible `AgentOptions` object: an unrelated extension value cannot
 * make continuation fail merely because it is not JSON, and later composition
 * inputs require a deliberate {@link SUBAGENT_DESCRIPTOR_VERSION} change. It
 * omits `subagentDepth` — cold resume trusts the persisted header's
 * `delegationDepth` as the monotone floor — and `outputSchema`, which belongs
 * to one activation's result contract rather than durable child composition.
 * Per-activation knobs such as `maxTokens` are omitted for the same reason as
 * `outputSchema`: they budget one activation. Cold resume requires the exact
 * live subagent tree root for authorization. It neither restores the prior budget
 * nor inherits the parent's current one; the resumed route's defaults apply instead.
 *
 * @module @deepseek-ai/dsh-subagent/descriptor
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { ToolRestriction } from '@deepseek-ai/dsh-tools'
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
 * Descriptor version for children without a role; also supported by older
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

const DESCRIPTOR_BASE_KEYS = [
  'version',
  'mode',
  'provider',
  'label',
] as const
const ONE_SHOT_DESCRIPTOR_KEYS = new Set(DESCRIPTOR_BASE_KEYS)
const CONTINUABLE_DESCRIPTOR_KEYS = new Set([
  ...DESCRIPTOR_BASE_KEYS,
  'agentProvider',
  'agentModel',
  'agentReasoningEffort',
  'persona',
  'toolFilter',
])
const FRESH_DESCRIPTOR_KEYS = new Set([...DESCRIPTOR_BASE_KEYS, 'role'])
const ROLE_KEYS = new Set(['instructions', 'permission'])
const TOOL_FILTER_KEYS = new Set(['allow', 'deny'])

/** Whether a persisted JSON value is an object record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Reject fields outside one versioned record's declared schema. */
function assertKnownKeys(value: Record<string, unknown>, keys: ReadonlySet<string>, path: string): void {
  const unknown = Object.keys(value).find(key => !keys.has(key))
  if (unknown !== undefined) {
    throw new Error(`persisted subagent descriptor ${path} has unknown field "${unknown}"`)
  }
}

/** Read one optional string field from a persisted descriptor record. */
function optionalString(value: Record<string, unknown>, key: string): string | undefined {
  if (!Object.hasOwn(value, key)) return undefined
  const field = value[key]
  if (typeof field !== 'string') {
    throw new Error(`persisted subagent descriptor ${key} must be a string`)
  }
  return field
}

/** Read one optional string-array field from a persisted tool restriction. */
function optionalStringArray(value: Record<string, unknown>, key: string): string[] | undefined {
  if (!Object.hasOwn(value, key)) return undefined
  const field = value[key]
  if (!Array.isArray(field)) {
    throw new Error(`persisted subagent descriptor toolFilter.${key} must be an array of strings`)
  }
  const items: unknown[] = field
  if (items.some(item => typeof item !== 'string')) {
    throw new Error(`persisted subagent descriptor toolFilter.${key} must be an array of strings`)
  }
  return items as string[]
}

/** Validate and reconstruct a persisted tool restriction. */
function parseToolFilter(value: unknown): ToolRestriction {
  if (!isRecord(value)) {
    throw new Error('persisted subagent descriptor toolFilter must be an object')
  }
  assertKnownKeys(value, TOOL_FILTER_KEYS, 'toolFilter')
  const allow = optionalStringArray(value, 'allow')
  const deny = optionalStringArray(value, 'deny')
  if (allow === undefined && deny === undefined) {
    throw new Error('persisted subagent descriptor toolFilter must declare allow and/or deny')
  }
  return {
    ...allow !== undefined ? { allow } : {},
    ...deny !== undefined ? { deny } : {},
  }
}

/** Validate the exact role stored by the role-bearing descriptor version. */
function parseRole(value: unknown): SubagentRoleOverlay {
  if (!isRecord(value)) throw new Error('persisted subagent descriptor role must be an object')
  assertKnownKeys(value, ROLE_KEYS, 'role')
  const instructions = value['instructions']
  const permission = value['permission']
  if (typeof instructions !== 'string') {
    throw new Error('persisted subagent descriptor role.instructions must be a string')
  }
  if (permission !== 'inherit' && permission !== 'read-only') {
    throw new Error('persisted subagent descriptor role.permission must be "inherit" or "read-only"')
  }
  return { instructions, permission }
}

/** Validate one persisted descriptor payload for the current runtime. */
function parseSubagentDescriptor(value: unknown): SubagentDescriptorData | undefined {
  if (!isRecord(value)) {
    throw new Error('persisted subagent descriptor payload must be an object')
  }
  const version = value['version']
  if (typeof version !== 'number') {
    throw new Error('persisted subagent descriptor version must be a number')
  }
  const boundDirectory = version === DIRECTORY_DESCRIPTOR_VERSION
  const freshDescriptor = boundDirectory || version === ROLE_DESCRIPTOR_VERSION
  if (version !== SUBAGENT_DESCRIPTOR_VERSION && !freshDescriptor) return undefined

  const mode = value['mode']
  if (freshDescriptor && mode !== 'continuable') {
    throw new Error(boundDirectory
      ? 'persisted subagent descriptor with a bound directory must be continuable'
      : 'persisted subagent descriptor with a role must be continuable')
  }
  if (mode !== 'one-shot' && mode !== 'continuable') {
    throw new Error('persisted subagent descriptor mode must be "one-shot" or "continuable"')
  }
  const legacyKeys = mode === 'one-shot' ? ONE_SHOT_DESCRIPTOR_KEYS : CONTINUABLE_DESCRIPTOR_KEYS
  assertKnownKeys(value, freshDescriptor ? FRESH_DESCRIPTOR_KEYS : legacyKeys, 'payload')
  const provider = value['provider']
  if (typeof provider !== 'string') {
    throw new Error('persisted subagent descriptor provider must be a string')
  }
  if (mode === 'one-shot') {
    const label = optionalString(value, 'label')
    return {
      version: SUBAGENT_DESCRIPTOR_VERSION,
      mode,
      provider,
      ...label !== undefined ? { label } : {},
    }
  }
  const label = value['label']
  if (typeof label !== 'string') {
    throw new Error('persisted subagent descriptor label must be a string')
  }
  if (freshDescriptor) {
    const role = boundDirectory && !Object.hasOwn(value, 'role') ? undefined : parseRole(value['role'])
    return { version, mode, provider, label, ...role === undefined ? {} : { role } }
  }
  const agentProvider = optionalString(value, 'agentProvider')
  const agentModel = optionalString(value, 'agentModel')
  const agentReasoningEffort = optionalString(value, 'agentReasoningEffort') as ReasoningEffortId | undefined
  const persona = optionalString(value, 'persona')
  const toolFilter = Object.hasOwn(value, 'toolFilter')
    ? parseToolFilter(value['toolFilter'])
    : undefined
  return {
    version: SUBAGENT_DESCRIPTOR_VERSION,
    mode,
    provider,
    label,
    ...agentProvider !== undefined ? { agentProvider } : {},
    ...agentModel !== undefined ? { agentModel } : {},
    ...agentReasoningEffort !== undefined ? { agentReasoningEffort } : {},
    ...persona !== undefined ? { persona } : {},
    ...toolFilter !== undefined ? { toolFilter } : {},
  }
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
 * @throws when a supported persisted payload does not match its complete
 *   declared schema.
 */
export function foldSubagentDescriptor(events: readonly SessionEvent[]): SubagentDescriptorData | undefined {
  const event = events.find(
    (candidate): candidate is SessionEvent<'subagent/descriptor'> => candidate.type === 'subagent/descriptor',
  )
  if (event === undefined) return undefined
  return parseSubagentDescriptor(event.data)
}
