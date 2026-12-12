/** Editable role records and the checks shared by field feedback and Save. */

/** Maximum number of custom roles in the Host settings list. */
export const MAX_SUBAGENT_ROLES = 32

/** One exact role binding; omitted effort uses the selected model's default. */
export interface SubagentRoleModel {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** Model-visible role settings stored by the Host, independent of their current availability. */
export interface SubagentRole {
  readonly id: string
  readonly description: string
  readonly instructions: string
  readonly enabled: boolean
  readonly permission: 'inherit' | 'read-only'
  readonly model?: SubagentRoleModel
}

/** Editable fields that do not depend on the catalog. */
export type SubagentRoleFields = Partial<Pick<SubagentRole, 'id' | 'description' | 'instructions' | 'permission'>>

/** A role draft keeps its editor identity across ID changes. */
export interface SubagentRoleDraft {
  readonly key: number
  readonly role: SubagentRole
}

/** Identifies the invalid fields without coupling the editor to locale copy. */
export interface SubagentRoleErrors {
  readonly id?: 'format' | 'duplicate'
  readonly description: boolean
  readonly instructions: boolean
}

/** One role row with field feedback and verified or unknown binding availability. */
export interface SubagentRoleRow extends SubagentRoleDraft {
  readonly errors: SubagentRoleErrors
  readonly bindingStatus?: 'unavailable' | 'unverified'
}

/** Model and effort choices from the directory, filtered by the staged allowlist. */
export interface SubagentRoleModelCandidate extends SubagentRoleModel {
  readonly key: string
  readonly providerName: string
  readonly modelName: string
  readonly efforts: readonly { readonly id: string; readonly name: string }[]
}

/** Editor actions stage changes; the shared form owns saving and discarding. */
export interface SubagentRoleActions {
  add: () => number | undefined
  remove: (key: number) => void
  edit: (key: number, fields: SubagentRoleFields) => void
  toggle: (key: number) => void
  selectModel: (key: number, modelKey: string | undefined) => void
  selectEffort: (key: number, effort: string | undefined) => void
}

/**
 * Validate role fields using the same constraints as the Host, including disabled roles.
 * @param drafts - Entire staged role list.
 * @returns Validation per draft in list order.
 */
export function validateRoles(drafts: readonly SubagentRoleDraft[]): SubagentRoleErrors[] {
  const ids = new Map<string, number>()
  for (const { role } of drafts) ids.set(role.id, (ids.get(role.id) ?? 0) + 1)
  return drafts.map(({ role }) => {
    let id: SubagentRoleErrors['id']
    if (!/^[a-z][a-z0-9-]{0,31}$/u.test(role.id)) id = 'format'
    else if (ids.get(role.id) !== 1) id = 'duplicate'
    return {
      ...id === undefined ? {} : { id },
      description: !/\S/u.test(role.description) || role.description.length > 512,
      instructions: !/\S/u.test(role.instructions) || role.instructions.length > 16000,
    }
  })
}

/**
 * Check whether a row can be saved under the current role list.
 * @param errors - Validation of the row's editable fields.
 * @returns Whether any field needs to be changed.
 */
export function roleHasErrors(errors: SubagentRoleErrors): boolean {
  return errors.id !== undefined || errors.description || errors.instructions
}

/**
 * Compare saved definitions, not their temporary editor identifiers or catalog availability.
 * @param left - First ordered role list.
 * @param right - Second ordered role list.
 * @returns Whether the lists describe the same settings.
 */
export function sameRoles(left: readonly SubagentRole[], right: readonly SubagentRole[]): boolean {
  return left.length === right.length && left.every((role, index) => {
    const other = right[index]
    return role.id === other?.id && role.description === other.description && role.instructions === other.instructions
      && role.enabled === other.enabled && role.permission === other.permission
      && role.model?.provider === other.model?.provider && role.model?.model === other.model?.model
      && role.model?.reasoningEffort === other.model?.reasoningEffort
  })
}
