/**
 * The complete account memberships a Pin or fork order write reconciles against,
 * derived from the same Host snapshots the browser orders by, so the
 * UiWorkspace service can complete the write without the browser in the loop.
 */
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { sectionForWorkspace, type WorkspaceSection } from './task-days.ts'
import { FLAT_SESSION_ORDER_KEY, TASK_FLAT_ORDER_KEY, type SessionOrderBy, type createWorkspaceViewStore } from './stores.ts'
import {
  currentRowSessionId, orderByRecency, owningGroupKey, pinCurrentBlank, reconcileManualOrder,
  sessionMemberIds, type SessionRowState, UNGROUPED_KEY,
} from './tree.ts'

/** What `pinSessionOrder` and `placeForkOrder` reconcile a Session's accounts against. */
export interface PinOrderSource {
  taskAccounts: ReadonlySet<string>
  taskIds: ReadonlySet<SessionId>
  members: Readonly<Record<string, readonly SessionId[]>>
  summaries: SessionListState['byId']
  rowState: Pick<SessionRowState, 'pinnedSessionIds' | 'archivedSessionIds'>
}

/**
 * Every account's complete membership: each Workspace, Ungrouped, and the flat list.
 * @param workspaces - current Host Workspaces.
 * @param list - current Session list snapshot.
 * @param rowState - registry-global pin and archive sets.
 * @returns the order source for one Pin or fork order write.
 */
export function pinOrderSource(
  workspaces: readonly WorkspaceView[],
  list: SessionListState,
  rowState: PinOrderSource['rowState'],
): PinOrderSource {
  const accounted = new Set(workspaces.flatMap(workspace => workspace.sessionIds))
  const tasks = workspaces.filter(workspace => sectionForWorkspace(workspace) === 'tasks')
  const taskIds = new Set(tasks.flatMap(workspace => workspace.sessionIds))
  const flat = sessionMemberIds(list)
  return {
    taskIds,
    taskAccounts: new Set([TASK_FLAT_ORDER_KEY, ...tasks.map(workspace => workspace.workspaceId)]),
    members: Object.fromEntries([
      ...workspaces.map(workspace => [workspace.workspaceId, workspace.sessionIds] as const),
      [UNGROUPED_KEY, list.ids.filter(id => list.byId[id] !== undefined && !accounted.has(id))],
      [FLAT_SESSION_ORDER_KEY, flat],
      ...(tasks.length === 0 ? [] : [[TASK_FLAT_ORDER_KEY, flat.filter(id => taskIds.has(id))] as const]),
    ]),
    summaries: list.byId,
    rowState,
  }
}

/**
 * The accounts that list a Session: its group (or Ungrouped) and the flat list.
 * @param workspaces - current Host Workspaces.
 * @param sessionId - the Session being pinned, or a fork source.
 * @returns the account keys a Pin fronts or a fork is placed in.
 */
export function pinOrderAccounts(workspaces: readonly WorkspaceView[], sessionId: SessionId): readonly string[] {
  const group = owningGroupKey(workspaces, sessionId)
  const accounts = [group, FLAT_SESSION_ORDER_KEY]
  const workspace = workspaces.find(item => item.workspaceId === group)
  if (workspace && sectionForWorkspace(workspace) === 'tasks') accounts.push(TASK_FLAT_ORDER_KEY)
  return accounts
}

/**
 * Derive unfiltered orders for display and for saving the selected blank before its first prompt.
 * @param source - All Workspace and Session memberships.
 * @param section - Owner of the saved orders.
 * @param orderBy - Active sorting mode.
 * @param saved - Existing positions, absent before the first manual order.
 * @param currentBlank - Selected blank, if any.
 * @returns Complete orders, including members hidden by the archive filter.
 */
export function sectionOrders(
  source: PinOrderSource, section: WorkspaceSection, orderBy: SessionOrderBy,
  saved: Readonly<Record<string, readonly string[]>> | undefined, currentBlank: SessionId | undefined,
): Record<string, SessionId[]> {
  const result: Record<string, SessionId[]> = {}
  for (const [key, ids] of Object.entries(source.members)) {
    if (source.taskAccounts.has(key) !== (section === 'tasks')) continue
    const ordered = orderBy === 'updated'
      ? orderByRecency(ids, source.summaries)
      : reconcileManualOrder(ids, saved?.[key], source.summaries, source.rowState)
    result[key] = pinCurrentBlank(ordered, currentBlank !== undefined && ids.includes(currentBlank) ? currentBlank : undefined)
  }
  return result
}

/**
 * Synchronize browser-local positions directly from the Host catalogs, including while the sidebar is a rail.
 * @param store - Shared browser viewing store.
 * @returns Consumer of the current Session and Workspace snapshots, scoped to one sidebar registration.
 */
export function createViewOrderSync(
  store: ReturnType<ReturnType<typeof createWorkspaceViewStore>['create']>,
): (list: SessionListState, workspace: WorkspaceSnapshot) => void {
  let inventory: readonly WorkspaceView[] | undefined
  return (list: SessionListState, workspace: WorkspaceSnapshot): void => {
    const { items, archivedSessionIds, pinnedSessionIds } = workspace
    const hasBaseline = workspace.phase === 'ready'
    const ready = hasBaseline && workspace.state !== 'loading'
    if (ready && items !== inventory) {
      inventory = items
      store.actions.retainAccountKeys([UNGROUPED_KEY, FLAT_SESSION_ORDER_KEY, TASK_FLAT_ORDER_KEY,
        ...items.map(item => item.workspaceId)])
    }
    const state = store.getSnapshot()
    if (list.phase !== 'ready' || (state.orderBy !== 'manual' && state.tasks?.orderBy !== 'manual')) return
    const blank = currentRowSessionId(list)
    if (blank === undefined || !list.byId[blank]?.blank) return
    const source = pinOrderSource(items, list, { archivedSessionIds, pinnedSessionIds })
    const accounts = pinOrderAccounts(items, blank)
    for (const section of ['projects', 'tasks'] as const) {
      const view = section === 'tasks' ? state.tasks : state
      if (view?.orderBy !== 'manual') continue
      const changed: Record<string, readonly string[]> = {}
      for (const key of accounts) {
        if (source.taskAccounts.has(key) !== (section === 'tasks')) continue
        if (!hasBaseline && key !== FLAT_SESSION_ORDER_KEY) continue
        const previous = view.sessionOrderByAccount[key] ?? []
        if (previous[0] === blank || !source.members[key]?.includes(blank)) continue
        // Until reconnection establishes departures, preserve every previously known member.
        changed[key] = [blank, ...previous.filter(id => id !== blank)]
      }
      if (Object.keys(changed).length === 0) continue
      const orders = ready ? sectionOrders(source, section, view.orderBy, view.sessionOrderByAccount, blank) : changed
      store.actions.syncSessionOrders(orders, section)
    }
  }
}
