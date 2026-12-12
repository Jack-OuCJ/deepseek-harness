/** Staged editor for the Host-owned subagent model settings and custom roles. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ModelProviderGroup } from '@deepseek-ai/dsh-api-settings-controller/types'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SettingsFormScope, SettingsFormShell } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  MAX_SUBAGENT_ROLES, roleHasErrors, sameRoles, validateRoles, type SubagentRole, type SubagentRoleActions,
  type SubagentRoleDraft, type SubagentRoleErrors, type SubagentRoleModel, type SubagentRoleModelCandidate, type SubagentRoleRow,
} from './subagent-role-draft.ts'

/** Namespace of the Host-owned subagent model-selection preference. */
export const SUBAGENT_MODEL_SELECTION_NS = 'subagent-model-selection-settings'

/** One exact provider/model route stored as user authorization. */
export interface AllowedSubagentModel {
  provider: string
  model: string
}

/** Settings fields stored for subagent model selection. */
export interface SubagentModelSelectionSettings {
  /** Whether model-facing child route selection is authorized; each delegation reads the saved value. */
  enabled: boolean
  /** Exact child routes offered to newly composed top-level Sessions. */
  allowedModels: AllowedSubagentModel[]
  /** Route for children started without route fields; omission inherits the parent route. */
  defaultModel?: AllowedSubagentModel
  /** Custom roles available independently of the model-selection switch. */
  roles?: readonly SubagentRole[]
}

/** One catalog row joined with a stored route that may no longer be advertised. */
export interface SubagentModelCandidate extends AllowedSubagentModel {
  /** Stable opaque identity used only for lookup. */
  key: string
  /** Adapter-owned provider display name. */
  providerName: string
  /** Adapter-owned model display name. */
  modelName: string
  /** Whether the current adapter catalog advertises this exact route. */
  available: boolean
  /** Whether the current draft authorizes this route. */
  selected: boolean
}

/** State rendered by the staged allowlist card. */
export interface SubagentModelSelectionCardState extends SettingsFormShell {
  /** Whether the draft enables model-facing child route selection. */
  enabled: boolean
  /** Live catalog joined with stored routes. */
  candidates: readonly SubagentModelCandidate[]
  /** Live catalog joined with the stored default route; `selected` marks the draft default. */
  defaultCandidates: readonly SubagentModelCandidate[]
  /** Key of the draft default route, or undefined to inherit the parent route. */
  defaultKey: string | undefined
  /** Adapter-directory request state. */
  catalogStatus: 'idle' | 'loading' | 'ready' | 'error'
  /** Whether any provider-local catalog request failed. */
  catalogPartial: boolean
  /** Whether a newer Host revision invalidated the current draft. */
  conflicted: boolean
  /** Whether the enabled allowlist currently needs at least one selected model. */
  missingAllowedModel: boolean
  /** Staged custom roles, including validation feedback and retained unavailable bindings. */
  roles: readonly SubagentRoleRow[]
  /** Currently advertised and allowed role model choices. */
  roleModels: readonly SubagentRoleModelCandidate[]
}

/** Registration-side face for the subagent model-selection card. */
export interface SubagentModelSelectionCardFace {
  hooks: {
    /** Card snapshot bound by the renderer as useSubagentModelSelectionCard. */
    subagentModelSelectionCard: SnapshotStore<SubagentModelSelectionCardState>
  }
  /** Stage the enabled state. */
  toggleEnabled: () => void
  /** Stage one exact route as allowed or denied. */
  toggleModel: (key: string) => void
  /** Stage the default route by candidate key, or undefined to inherit the parent route. */
  selectDefault: (key: string | undefined) => void
  /** Retry the adapter directory. */
  retryCatalog: () => void
  /** Stage custom role edits in this same settings draft. */
  roleActions: SubagentRoleActions
  /** Persist model and role changes in one revision-fenced mutation. */
  save: () => void
  /** Discard all staged settings in this namespace. */
  discard: () => void
}

/**
 * Stable identity for one exact route; callers resolve it by lookup and never parse it.
 * @param route - Provider/model route to identify.
 * @returns Opaque key for lookup within the card.
 */
export function subagentModelKey(route: AllowedSubagentModel): string {
  return `${route.provider}\0${route.model}`
}

/**
 * Join live adapter metadata with stored routes that remain removable after disappearance.
 * @param groups - Current model directory grouped by provider.
 * @param stored - Routes in the effective settings value.
 * @param selected - Opaque route keys selected in the current draft.
 * @returns Candidate rows for the card.
 */
export function subagentModelCandidates(
  groups: readonly ModelProviderGroup[],
  stored: readonly AllowedSubagentModel[],
  selected: ReadonlySet<string>,
): SubagentModelCandidate[] {
  const storedByKey = new Map(stored.map(route => [subagentModelKey(route), route]))
  const candidates = groups.flatMap(group => group.models.map((model): SubagentModelCandidate => {
    const route = { provider: group.id, model: model.id }
    const key = subagentModelKey(route)
    storedByKey.delete(key)
    return {
      ...route,
      key,
      providerName: group.name,
      modelName: model.name,
      available: true,
      selected: selected.has(key),
    }
  }))
  for (const route of storedByKey.values()) {
    const key = subagentModelKey(route)
    candidates.push({
      ...route,
      key,
      providerName: route.provider,
      modelName: route.model,
      available: false,
      selected: selected.has(key),
    })
  }
  return candidates
}

function sameDefault(left: AllowedSubagentModel | undefined, right: AllowedSubagentModel | undefined): boolean {
  return left === undefined || right === undefined
    ? left === right
    : subagentModelKey(left) === subagentModelKey(right)
}

function sameRoutes(left: readonly AllowedSubagentModel[], right: readonly AllowedSubagentModel[]): boolean {
  if (left.length !== right.length) return false
  const rightKeys = new Set(right.map(subagentModelKey))
  return left.every(route => rightKeys.has(subagentModelKey(route)))
}

/** Bridges one configuration form and the live adapter directory onto a staged card. */
export class SubagentModelSelectionCardController {
  private catalogGroups: readonly ModelProviderGroup[] = []
  private catalogFailedProviders: ReadonlySet<string> = new Set()
  private catalogStatus: SubagentModelSelectionCardState['catalogStatus'] = 'idle'
  private draftEnabled: boolean | undefined
  private draftRoutes: Map<string, AllowedSubagentModel> | undefined
  private draftDefault: AllowedSubagentModel | undefined
  private draftRoles: readonly SubagentRoleDraft[] | undefined
  private roleKeys = new Map<string, number[]>()
  private nextRoleKey = 0
  private draftRevision: number | undefined
  private saving = false
  private failed = false
  private conflicted = false
  private disposed = false
  private saveGeneration = 0
  private catalogGeneration = 0
  private readonly store: SnapshotStore<SubagentModelSelectionCardState>
  private readonly unsubscribe: () => void

  /**
   * @param scope - bound `subagent-model-selection` configuration form.
   * @param ctx - the card plugin's context, whose `remote.models` namespace
   * answers the Host model catalog.
   */
  constructor(
    private readonly scope: SettingsFormScope<SubagentModelSelectionSettings>,
    private readonly ctx: ClientContext,
  ) {
    this.store = createSnapshotStore(this.projection())
    this.unsubscribe = scope.subscribe(() => {
      if (!this.saving && this.draftRoutes !== undefined
        && this.scope.getSnapshot().revision !== this.draftRevision) {
        if (this.matchesHost()) this.clearDraft(true)
        else this.conflicted = true
      }
      if (this.catalogWanted()) void this.loadCatalog()
      this.publish()
    })
    if (this.catalogWanted()) void this.loadCatalog()
  }

  /** Stop observing settings and suppress late directory/write settlements. */
  dispose(): void {
    this.disposed = true
    this.saveGeneration += 1
    this.catalogGeneration += 1
    this.unsubscribe()
  }

  /**
   * Build the renderer face for this card.
   * @returns The snapshot and staged card actions injected into the renderer.
   */
  inject(): SubagentModelSelectionCardFace {
    return {
      hooks: { subagentModelSelectionCard: this.store },
      toggleEnabled: () => { this.toggleEnabled() },
      toggleModel: (key) => { this.toggleModel(key) },
      selectDefault: (key) => { this.selectDefault(key) },
      retryCatalog: () => { void this.loadCatalog() },
      roleActions: {
        add: () => this.addRole(),
        remove: (key) => { this.removeRole(key) },
        edit: (key, fields) => { this.updateRole(key, role => ({ ...role, ...fields })) },
        toggle: (key) => { this.updateRole(key, role => ({ ...role, enabled: !role.enabled })) },
        selectModel: (key, modelKey) => { this.selectRoleModel(key, modelKey) },
        selectEffort: (key, effort) => { this.selectRoleEffort(key, effort) },
      },
      save: () => { void this.save() },
      discard: () => { this.discard() },
    }
  }

  private currentRoutes(): AllowedSubagentModel[] {
    return this.scope.getSnapshot().value?.allowedModels.map(route => ({ ...route })) ?? []
  }

  private currentDefault(): AllowedSubagentModel | undefined {
    const route = this.scope.getSnapshot().value?.defaultModel
    return route === undefined ? undefined : { provider: route.provider, model: route.model }
  }

  private desiredDefault(): AllowedSubagentModel | undefined {
    return this.draftRoutes === undefined ? this.currentDefault() : this.draftDefault
  }

  private currentRoles(): readonly SubagentRole[] {
    return (this.scope.getSnapshot().value?.roles ?? []).map(({ model, ...role }) => {
      if (model == null) return role
      const { provider, model: modelId, reasoningEffort } = model
      return { ...role, model: { provider, model: modelId, ...reasoningEffort == null ? {} : { reasoningEffort } } }
    })
  }

  private currentRoleDrafts(): SubagentRoleDraft[] {
    const previous = this.roleKeys
    const keys = new Map<string, number[]>()
    const drafts = this.currentRoles().map((role) => {
      // Direct settings edits can contain duplicate ids; keep every occurrence editable.
      const siblings = keys.get(role.id) ?? []
      const key = previous.get(role.id)?.[siblings.length] ?? this.nextRoleKey++
      siblings.push(key)
      keys.set(role.id, siblings)
      return { key, role }
    })
    this.roleKeys = keys
    return drafts
  }

  private matchesHostModels(): boolean {
    return this.currentEnabled() === this.enabled()
      && sameRoutes(this.currentRoutes(), this.desiredRoutes())
      && sameDefault(this.currentDefault(), this.desiredDefault())
  }

  private matchesHost(): boolean {
    return this.matchesHostModels()
      && (this.draftRoles === undefined || sameRoles(this.currentRoles(), this.draftRoles.map(draft => draft.role)))
  }

  /** The default-route choice is always shown, so the catalog loads once the form is ready. */
  private catalogWanted(): boolean {
    return this.catalogStatus === 'idle' && this.scope.getSnapshot().status === 'ready'
  }

  private currentEnabled(): boolean {
    return this.scope.getSnapshot().value?.enabled ?? false
  }

  private selected(): Set<string> {
    return new Set(this.draftRoutes?.keys() ?? this.currentRoutes().map(subagentModelKey))
  }

  private enabled(): boolean {
    return this.draftEnabled ?? this.currentEnabled()
  }

  private beginDraft(): Map<string, AllowedSubagentModel> {
    if (this.draftRoutes === undefined) {
      const snapshot = this.scope.getSnapshot()
      this.draftEnabled = snapshot.value?.enabled ?? false
      this.draftRoutes = new Map(
        snapshot.value?.allowedModels.map(route => [subagentModelKey(route), { ...route }]) ?? [],
      )
      this.draftDefault = this.currentDefault()
      this.draftRoles = this.currentRoleDrafts()
      this.draftRevision = snapshot.revision
    }
    return this.draftRoutes
  }

  private toggleEnabled(): void {
    const snapshot = this.scope.getSnapshot()
    if (this.disposed || snapshot.status !== 'ready' || !snapshot.writable || this.saving) return
    this.beginDraft()
    this.draftEnabled = !this.draftEnabled
    this.failed = false
    this.publish()
  }

  private selectDefault(key: string | undefined): void {
    const snapshot = this.scope.getSnapshot()
    if (this.disposed || snapshot.status !== 'ready' || !snapshot.writable || this.saving) return
    const candidate = key === undefined ? undefined : this.defaultCandidates().find(candidate => candidate.key === key)
    if (key !== undefined && candidate === undefined) return
    this.beginDraft()
    this.draftDefault = candidate === undefined ? undefined : { provider: candidate.provider, model: candidate.model }
    this.failed = false
    this.publish()
  }

  private toggleModel(key: string): void {
    if (!this.enabled() || this.saving || !this.scope.getSnapshot().writable) return
    const candidate = this.candidates().find(candidate => candidate.key === key)
    if (candidate === undefined) return
    const routes = this.beginDraft()
    if (routes.has(key)) routes.delete(key)
    else routes.set(key, { provider: candidate.provider, model: candidate.model })
    this.failed = false
    this.publish()
  }

  private addRole(): number | undefined {
    if (!this.rolesWritable()) return undefined
    const drafts = this.desiredRoleDrafts()
    if (drafts.length >= MAX_SUBAGENT_ROLES) return undefined
    const key = this.nextRoleKey++
    this.stageRoles([...drafts, { key, role: { id: '', description: '', instructions: '', enabled: true, permission: 'inherit' } }])
    return key
  }

  private removeRole(key: number): void {
    if (!this.rolesWritable()) return
    const drafts = this.desiredRoleDrafts()
    const next = drafts.filter(draft => draft.key !== key)
    if (next.length !== drafts.length) this.stageRoles(next)
  }

  private updateRole(key: number, edit: (role: SubagentRole) => SubagentRole): void {
    if (!this.rolesWritable()) return
    const drafts = this.desiredRoleDrafts()
    const index = drafts.findIndex(draft => draft.key === key)
    const draft = drafts[index]
    if (draft === undefined) return
    const next = edit(draft.role)
    if (next !== draft.role) this.stageRoles(drafts.with(index, { key, role: next }))
  }

  private rolesWritable(): boolean {
    const { status, writable } = this.scope.getSnapshot()
    return !this.disposed && status === 'ready' && writable && !this.saving
  }

  private stageRoles(drafts: readonly SubagentRoleDraft[]): void {
    this.beginDraft()
    this.draftRoles = drafts
    this.failed = false
    this.publish()
  }

  private selectRoleModel(key: number, modelKey: string | undefined): void {
    this.updateRole(key, (role) => {
      if (modelKey === undefined) {
        const { model, ...inherit } = role
        return model === undefined ? role : inherit
      }
      const candidate = this.roleModels().find(model => model.key === modelKey)
      return candidate === undefined || (role.model !== undefined && subagentModelKey(role.model) === modelKey)
        ? role
        : { ...role, model: { provider: candidate.provider, model: candidate.model } }
    })
  }

  private selectRoleEffort(key: number, effort: string | undefined): void {
    this.updateRole(key, (role) => {
      if (role.model === undefined || role.model.reasoningEffort === effort) return role
      const { provider, model } = role.model
      const candidate = this.roleModels().find(candidate => candidate.provider === provider && candidate.model === model)
      if (candidate === undefined || (effort !== undefined && !candidate.efforts.some(choice => choice.id === effort))) return role
      return { ...role, model: { provider, model, ...effort === undefined ? {} : { reasoningEffort: effort } } }
    })
  }

  private desiredRoleDrafts(): readonly SubagentRoleDraft[] {
    return this.draftRoles ?? this.currentRoleDrafts()
  }

  private clearDraft(landed = false): void {
    if (landed && this.draftRoles !== undefined) {
      this.roleKeys = new Map(this.draftRoles.map(({ key, role }) => [role.id, [key]]))
    }
    this.draftEnabled = undefined
    this.draftRoutes = undefined
    this.draftDefault = undefined
    this.draftRoles = undefined
    this.draftRevision = undefined
    this.failed = false
    this.conflicted = false
  }

  private discard(): void {
    if (this.saving) return
    this.clearDraft()
    this.publish()
  }

  private candidates(): SubagentModelCandidate[] {
    const retained = new Map(this.currentRoutes().map(route => [subagentModelKey(route), route]))
    for (const [key, route] of this.draftRoutes ?? []) retained.set(key, route)
    return subagentModelCandidates(this.catalogGroups, [...retained.values()], this.selected())
  }

  private defaultCandidates(): SubagentModelCandidate[] {
    const retained = new Map<string, AllowedSubagentModel>()
    for (const route of [this.currentDefault(), this.desiredDefault()]) {
      if (route !== undefined) retained.set(subagentModelKey(route), route)
    }
    const desired = this.desiredDefault()
    return subagentModelCandidates(this.catalogGroups, [...retained.values()],
      new Set(desired === undefined ? [] : [subagentModelKey(desired)]))
  }

  private desiredRoutes(): AllowedSubagentModel[] {
    return [...this.draftRoutes?.values() ?? this.currentRoutes()].map(route => ({ ...route }))
  }

  private async save(): Promise<void> {
    const snapshot = this.scope.getSnapshot()
    const desiredEnabled = this.enabled()
    const desired = this.desiredRoutes()
    const desiredDefault = this.desiredDefault()
    const drafts = this.desiredRoleDrafts()
    const desiredRoles = drafts.map(draft => draft.role)
    const rolesChanged = !sameRoles(this.currentRoles(), desiredRoles)
    const modelsChanged = !this.matchesHostModels()
    if (!this.rolesWritable() || (!modelsChanged && !rolesChanged) || (desiredEnabled && desired.length === 0)
      || validateRoles(drafts).some(roleHasErrors)) return
    if (this.draftRoutes !== undefined && snapshot.revision !== this.draftRevision) {
      this.conflicted = true
      this.publish()
      return
    }
    const generation = this.saveGeneration
    this.saving = true
    this.failed = false
    this.conflicted = false
    this.publish()
    await this.scope.mutate([
      ...modelsChanged ? [
        { op: 'set' as const, path: ['enabled'], value: desiredEnabled },
        { op: 'set' as const, path: ['allowedModels'], value: desired.map(route => ({ ...route })) },
      ] : [],
      ...sameDefault(this.currentDefault(), desiredDefault)
        ? []
        : [desiredDefault === undefined
          ? { op: 'unset' as const, path: ['defaultModel'] }
          : { op: 'set' as const, path: ['defaultModel'], value: { ...desiredDefault } }],
      ...rolesChanged ? [{
        op: 'set' as const,
        path: ['roles'],
        value: desiredRoles.map(({ model, ...role }) => ({ ...role, ...model === undefined ? {} : { model: { ...model } } })),
      }] : [],
    ], this.draftRevision)
    if (generation !== this.saveGeneration) return
    const landed = this.matchesHost()
    this.saving = false
    this.failed = !landed
    if (landed) this.clearDraft(true)
    this.publish()
  }

  /** Invalidate and reload model candidates after a Host model input changes. */
  refreshCatalog(): void {
    if (this.disposed) return
    this.catalogGeneration += 1
    this.catalogStatus = 'idle'
    this.catalogFailedProviders = new Set()
    if (this.catalogWanted()) void this.loadCatalog()
    else this.publish()
  }

  /** Drop Host-specific candidates and drafts, then reload after reconnecting. */
  resetConnection(): void {
    if (this.disposed) return
    this.saveGeneration += 1
    this.saving = false
    this.clearDraft()
    this.roleKeys.clear()
    this.catalogGroups = []
    this.refreshCatalog()
  }

  private async loadCatalog(): Promise<void> {
    if (this.disposed || this.catalogStatus === 'loading') return
    const generation = this.catalogGeneration
    this.catalogStatus = 'loading'
    this.catalogFailedProviders = new Set()
    this.publish()
    const response = await this.ctx.remote.models.catalog()
    if (generation !== this.catalogGeneration) return
    if (response.ok) {
      this.catalogGroups = response.value.groups
      this.catalogFailedProviders = new Set(response.value.failures.map(failure => failure.id))
      this.catalogStatus = 'ready'
    } else {
      this.catalogStatus = 'error'
    }
    this.publish()
  }

  private roleModels(): SubagentRoleModelCandidate[] {
    if (this.catalogStatus !== 'ready') return []
    const allowed = this.enabled() ? this.selected() : undefined
    return this.catalogGroups.flatMap(group => group.models.flatMap((model) => {
      const route = { provider: group.id, model: model.id }
      const key = subagentModelKey(route)
      return allowed !== undefined && !allowed.has(key) ? [] : [{
        ...route, key, providerName: group.name, modelName: model.name, efforts: model.reasoning?.efforts ?? [],
      }]
    }))
  }

  private bindingStatus(
    binding: SubagentRoleModel | undefined,
    models: ReadonlyMap<string, SubagentRoleModelCandidate>,
    allowed: ReadonlySet<string> | undefined,
  ): SubagentRoleRow['bindingStatus'] {
    if (binding === undefined) return undefined
    const key = subagentModelKey(binding)
    if (allowed !== undefined && !allowed.has(key)) return 'unavailable'
    if (this.catalogStatus !== 'ready' || this.catalogFailedProviders.has(binding.provider)) return 'unverified'
    const model = models.get(key)
    return model === undefined
      || (binding.reasoningEffort !== undefined && !model.efforts.some(effort => effort.id === binding.reasoningEffort))
      ? 'unavailable'
      : undefined
  }

  private projection(): SubagentModelSelectionCardState {
    const snapshot = this.scope.getSnapshot()
    const desiredDefault = this.desiredDefault()
    const enabled = this.enabled()
    const allowed = enabled ? this.selected() : undefined
    const missingAllowedModel = allowed?.size === 0
    const roleModels = this.roleModels()
    const modelByKey = new Map(roleModels.map(model => [model.key, model]))
    const drafts = this.desiredRoleDrafts()
    const errors = validateRoles(drafts)
    const roles = drafts.map((draft, index): SubagentRoleRow => {
      const bindingStatus = this.bindingStatus(draft.role.model, modelByKey, allowed)
      const draftErrors = errors[index] as SubagentRoleErrors // validateRoles maps this same draft array.
      return { ...draft, errors: draftErrors, ...bindingStatus === undefined ? {} : { bindingStatus } }
    })
    return {
      available: snapshot.status === 'ready',
      writable: snapshot.writable,
      dirty: !this.matchesHost(),
      invalid: missingAllowedModel || errors.some(roleHasErrors),
      saving: this.saving,
      failed: this.failed,
      enabled,
      candidates: this.candidates(),
      defaultCandidates: this.defaultCandidates(),
      defaultKey: desiredDefault === undefined ? undefined : subagentModelKey(desiredDefault),
      catalogStatus: this.catalogStatus,
      catalogPartial: this.catalogFailedProviders.size > 0,
      conflicted: this.conflicted,
      missingAllowedModel,
      roles,
      roleModels,
    }
  }

  private publish(): void {
    this.store.set(this.projection())
  }
}
