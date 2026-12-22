/**
 * The workspace browser's viewing store: the session-list grouping mode,
 * persisted across reloads. Module level exports the factory only (a
 * module-level handle would pin the store identity across plugin reloads);
 * register() receives the factory and the browser derives its PropsStore
 * share from the return type.
 */
import { defineStore, type EngineStoreHandle } from '@deepseek-ai/dsh-client-store'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { WorkspaceSection } from './task-days.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { reconcileManualOrder, type ArchivedFilter, type SessionRowState } from './tree.ts'

/** Browser-local order account for the hierarchy-free flat Session list. */
export const FLAT_SESSION_ORDER_KEY = '__flat_session_order__'
/** Tasks keep a separate manual order; Pinned still uses the complete global flat account. */
export const TASK_FLAT_ORDER_KEY = '__task_flat_order__'

/** Session-list grouping mode: sibling Workspace sections, a Workspace tree, or one flat list. */
export type SessionGroupBy = 'workspace' | 'workspace-tree' | 'flat'
/** Session order: saved manual positions or current recency. */
export type SessionOrderBy = 'manual' | 'updated'

/** Stable identities include temporarily empty sections. */
export const SIDEBAR_SECTIONS = ['pinned', 'projects', 'tasks', 'recent'] as const

/** A first-level workspace sidebar section in the saved display order. */
export type SidebarSection = typeof SIDEBAR_SECTIONS[number]

/** Workspace browser viewing state persisted across surface remounts and reloads. */
type SectionView = {
  groupBy: SessionGroupBy
  orderBy: SessionOrderBy
  /** Saved manual order per Workspace group plus the browser-local flat-list account. */
  sessionOrderByAccount: Record<string, string[]>
  /** Archived-row visibility; omitted in pre-filter v5 snapshots and read as 'default'. */
  archivedFilter?: ArchivedFilter
}

/** Existing v5 preferences belong to Projects. Tasks start with the default grouped view. */
type WorkspaceViewState = SectionView & {
  tasks?: SectionView
  /** Only empty task Workspaces lack a Session archive marker. Absent before the first such archive. */
  archivedEmptyTasks?: WorkspaceId[]
  groupExpansion: Record<string, boolean>
  sectionOrder?: SidebarSection[]
  /** Section and calendar keys survive changes to Workspace membership. Recent keeps its loose-group key. */
  sectionExpansion?: Record<string, boolean>
}

type SessionOrderSource = {
  taskAccounts?: ReadonlySet<string>
  members: Readonly<Record<string, readonly SessionId[]>>
  summaries: SessionListState['byId']
  rowState: Pick<SessionRowState, 'pinnedSessionIds' | 'archivedSessionIds'>
}

/**
 * Annotation twin of the actions literal below (the export needs a declared
 * return type); drift fails assignability at the defineStore call.
 * An omitted section targets Projects, including Recent and the shared Pinned order.
 */
type WorkspaceViewActions = {
  setGroupBy: (draft: WorkspaceViewState, mode: SessionGroupBy, section?: WorkspaceSection) => void
  setSectionExpanded: (draft: WorkspaceViewState, key: string, expanded: boolean) => void
  moveSection: (draft: WorkspaceViewState, source: SidebarSection, target: SidebarSection, side: 'before' | 'after') => void
  setOrderBy: (
    draft: WorkspaceViewState,
    mode: SessionOrderBy,
    initialOrders: Readonly<Record<string, readonly string[]>>,
    section?: WorkspaceSection,
  ) => void
  setGroupExpanded: (draft: WorkspaceViewState, key: string, expanded: boolean) => void
  archiveEmptyTasks: (draft: WorkspaceViewState, ids: readonly WorkspaceId[]) => void
  retainAccountKeys: (draft: WorkspaceViewState, workspaceKeys: readonly string[]) => void
  syncSessionOrders: (
    draft: WorkspaceViewState,
    orders: Readonly<Record<string, readonly string[]>>,
    section?: WorkspaceSection,
  ) => void
  setSessionOrder: (
    draft: WorkspaceViewState,
    accountKey: string,
    order: readonly string[],
    initialOrders: Readonly<Record<string, readonly string[]>>,
    section?: WorkspaceSection,
  ) => void
  pinSessionOrder: (
    draft: WorkspaceViewState,
    sessionId: string,
    accountKeys: readonly string[],
    source: SessionOrderSource,
  ) => void
  placeForkOrder: (
    draft: WorkspaceViewState,
    childId: string,
    sourceId: string,
    accountKeys: readonly string[],
    source: SessionOrderSource,
  ) => void
  setArchivedFilter: (draft: WorkspaceViewState, filter: ArchivedFilter, section?: WorkspaceSection) => void
}

function initialView(): SectionView {
  return { groupBy: 'workspace', orderBy: 'updated', archivedFilter: 'default', sessionOrderByAccount: {} }
}

function writableSection(state: WorkspaceViewState, section: WorkspaceSection): SectionView {
  if (section === 'projects') return state
  return state.tasks ??= initialView()
}

/** Copy read-only projections into the persisted mutable store representation. */
function copySessionOrders(
  orders: Readonly<Record<string, readonly string[]>>,
): Record<string, string[]> {
  return Object.fromEntries(Object.entries(orders).map(([key, order]) => [key, [...order]]))
}

/**
 * Create the workspace browser viewing store handle.
 * @returns the store handle (spec + type + identity + factory in one).
 */
export function createWorkspaceViewStore(): EngineStoreHandle<WorkspaceViewState, WorkspaceViewActions> {
  return defineStore({
    init: (): WorkspaceViewState => ({
      ...initialView(),
      groupExpansion: {},
    }),
    persist: 'dsh.workspace.view.v5',
    actions: {
      setGroupBy: (d, mode, section = 'projects') => { writableSection(d, section).groupBy = mode },
      setSectionExpanded: (d, key, expanded) => {
        d.sectionExpansion ??= {}
        d.sectionExpansion[key] = expanded
      },
      moveSection: (d, source, target, side) => {
        if (source === target) return
        const order = (d.sectionOrder ?? SIDEBAR_SECTIONS).filter(id => id !== source)
        order.splice(order.indexOf(target) + Number(side === 'after'), 0, source)
        d.sectionOrder = order
      },
      setOrderBy: (state, mode, initialOrders, section = 'projects') => {
        const d = writableSection(state, section)
        if (mode === d.orderBy) return
        d.sessionOrderByAccount = mode === 'manual' ? copySessionOrders(initialOrders) : {}
        d.orderBy = mode
      },
      setGroupExpanded: (d, key: string, expanded: boolean) => { d.groupExpansion[key] = expanded },
      archiveEmptyTasks: (d, ids) => {
        d.archivedEmptyTasks = [...new Set([...(d.archivedEmptyTasks ?? []), ...ids])]
      },
      retainAccountKeys: (d, workspaceKeys: readonly string[]) => {
        const retained = new Set(workspaceKeys)
        if (d.archivedEmptyTasks) d.archivedEmptyTasks = d.archivedEmptyTasks.filter(id => retained.has(id))
        d.groupExpansion = Object.fromEntries(
          Object.entries(d.groupExpansion).filter(([key]) => retained.has(key)),
        )
        for (const view of [d, d.tasks]) {
          if (!view) continue
          view.sessionOrderByAccount = Object.fromEntries(
            Object.entries(view.sessionOrderByAccount).filter(([key]) => retained.has(key)),
          )
        }
        delete (d as WorkspaceViewState & { sessionUpdatedAtByAccount?: unknown }).sessionUpdatedAtByAccount
      },
      syncSessionOrders: (state, orders, section = 'projects') => {
        const d = writableSection(state, section)
        if (d.orderBy !== 'manual') return
        Object.assign(d.sessionOrderByAccount, copySessionOrders(orders))
      },
      setSessionOrder: (state, accountKey, order, initialOrders, section = 'projects') => {
        const d = writableSection(state, section)
        if (d.orderBy === 'updated') d.sessionOrderByAccount = copySessionOrders(initialOrders)
        else Object.assign(d.sessionOrderByAccount, copySessionOrders(initialOrders))
        d.orderBy = 'manual'
        d.sessionOrderByAccount[accountKey] = [...order]
      },
      pinSessionOrder: (d, sessionId, accountKeys, source) => {
        const selected = new Set(accountKeys)
        const orders: Record<WorkspaceSection, Record<string, string[]>> = { projects: {}, tasks: {} }
        for (const [key, members] of Object.entries(source.members)) {
          const section = source.taskAccounts?.has(key) ? 'tasks' : 'projects'
          const saved = writableSection(d, section).sessionOrderByAccount[key]
          const order = reconcileManualOrder(members, saved, source.summaries, source.rowState)
          orders[section][key] = selected.has(key) ? [sessionId, ...order.filter(id => id !== sessionId)] : order
        }
        d.sessionOrderByAccount = orders.projects
        if (d.tasks) d.tasks.sessionOrderByAccount = orders.tasks
      },
      placeForkOrder: (state, childId, sourceId, accountKeys, source) => {
        const selected = new Set(accountKeys)
        for (const [key, members] of Object.entries(source.members)) {
          const d = source.taskAccounts?.has(key) ? state.tasks : state
          if (d?.orderBy !== 'manual' || !selected.has(key) || d.sessionOrderByAccount[key]?.includes(childId)) continue
          const order: string[] = reconcileManualOrder(members, d.sessionOrderByAccount[key], source.summaries, source.rowState)
            .filter(id => id !== childId)
          const at = order.indexOf(sourceId)
          if (at === -1) continue
          d.sessionOrderByAccount[key] = [...order.slice(0, at), childId, ...order.slice(at)]
        }
      },
      setArchivedFilter: (d, filter, section = 'projects') => { writableSection(d, section).archivedFilter = filter },
    },
  })
}

/** The bound write set of one viewing-store instance (what the UiWorkspace service drives). */
export type WorkspaceViewStoreActions = ReturnType<ReturnType<typeof createWorkspaceViewStore>['create']>['actions']
