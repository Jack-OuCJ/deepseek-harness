/** Project the existing Workspace inventory into independent sidebar trees. */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceBrowserProps } from '../contract/slots.ts'
import { sectionOrders, type PinOrderSource } from '../pin-order.ts'
import { FLAT_SESSION_ORDER_KEY, TASK_FLAT_ORDER_KEY, type SessionGroupBy } from '../stores.ts'
import { sectionForWorkspace, taskDay, type WorkspaceSection } from '../task-days.ts'
import {
  owningParentFolder, UNGROUPED_KEY, type ArchivedFilter, type GroupNode, type SessionOrderBy,
  pinnedSectionMembers, type SessionRowState,
} from '../tree.ts'

/**
 * Keep calendar labels current across local midnight, including short and long days.
 * @returns The local day used for both bucketing and labels.
 */
export function useCalendarDay(): number {
  const [today, setToday] = useState(Date.now)
  useEffect(() => {
    const next = new Date(today)
    next.setHours(24, 0, 0, 0)
    const timer = window.setTimeout(() => { setToday(Date.now()) }, next.getTime() - Date.now())
    return () => { window.clearTimeout(timer) }
  }, [today])
  return today
}

/**
 * Only workspaces in the same section and date can be ancestors or drag siblings.
 * @param workspaces - Full inventory, including rows hidden by the archive filter.
 * @param orderedWorkspaces - Visible rows with the Session order used for dragging.
 * @param nest - Which sections honor folder ancestry within each tree.
 * @param today - Local calendar reference in milliseconds.
 * @returns Visible drag buckets and parents, plus tree membership for the full inventory.
 */
export function workspaceTrees(
  workspaces: readonly WorkspaceView[], orderedWorkspaces: readonly WorkspaceView[],
  nest: Record<WorkspaceSection, boolean>, today: number,
): {
  buckets: Map<string, WorkspaceView[]>
  treeKey: (id: string) => string
  parents: Map<string, WorkspaceId | undefined>
} {
  const keys = new Map<string, string>([[UNGROUPED_KEY, 'recent']])
  const treeKey = (id: string) => keys.get(id) ?? 'projects'
  const folders = new Map<string, Map<string, WorkspaceId | undefined>>()
  for (const workspace of workspaces) {
    const day = taskDay(workspace, today)
    if (day !== undefined) keys.set(workspace.workspaceId, day)
    if (!nest[day === undefined ? 'projects' : 'tasks']) continue
    // Hiding an archived Workspace cannot make a shared main folder unambiguous.
    const key = day ?? 'projects'
    const ids = folders.get(key) ?? new Map<string, WorkspaceId | undefined>()
    ids.set(workspace.path, ids.has(workspace.path) ? undefined : workspace.workspaceId)
    folders.set(key, ids)
  }
  const buckets = new Map<string, WorkspaceView[]>()
  for (const workspace of orderedWorkspaces) {
    const key = treeKey(workspace.workspaceId)
    const bucket = buckets.get(key)
    if (bucket) bucket.push(workspace)
    else buckets.set(key, [workspace])
  }
  const parents = new Map<string, WorkspaceId | undefined>()
  for (const [key, bucket] of buckets) {
    const ids = folders.get(key)
    if (!ids) continue
    const paths = bucket.map(workspace => workspace.path).filter(path => ids.get(path) !== undefined)
    for (const workspace of bucket) {
      const path = owningParentFolder(workspace.path, paths)
      if (path !== undefined) parents.set(workspace.workspaceId, ids.get(path))
    }
  }
  return { buckets, treeKey, parents }
}

/**
 * Split after global pin, archive and loose membership resolution, omitting empty days.
 * @param groups - Visible groups in Host order.
 * @param treeKey - Resolve the tree for a Workspace id or the loose group.
 * @returns Sibling rows by tree and most recent calendar buckets first.
 */
export function sectionGroups(groups: readonly GroupNode[], treeKey: (id: string) => string): {
  byTree: Map<string, GroupNode[]>
  days: string[]
} {
  const byTree = new Map<string, GroupNode[]>()
  for (const group of groups) {
    const key = treeKey(group.key)
    const bucket = byTree.get(key)
    if (bucket) bucket.push(group)
    else byTree.set(key, [group])
  }
  const days = [...byTree.keys()].filter(key => key !== 'projects' && key !== 'recent')
  days.sort((a, b) => {
    if (a === 'earlier') return 1
    if (b === 'earlier') return -1
    return b.localeCompare(a)
  })
  return { byTree, days }
}

/**
 * Keep manual orders live across search, rail layout and section view changes.
 * @param section - Sidebar owner of the view preferences and manual accounts.
 * @param inputs - Full Host snapshots and the browser's viewing-store bindings.
 * @returns Ordered Workspace rows, section members and actions scoped to this section.
 */
export function useSectionView(section: WorkspaceSection, inputs: Pick<WorkspaceBrowserProps, 'useStore' | 'actions'> & {
  list: SessionListState
  workspaces: readonly WorkspaceView[]
  source: PinOrderSource
  currentBlank: SessionId | undefined
  archivedEmptyIds: ReadonlySet<WorkspaceId>
}): {
  groupBy: SessionGroupBy
  orderBy: SessionOrderBy
  archivedFilter: ArchivedFilter
  rowState: SessionRowState
  flatKey: string
  flat: SessionId[]
  ordinary: SessionId[]
  pinned: ReadonlySet<SessionId>
  catalog: SessionListState
  orderedWorkspaces: WorkspaceView[]
  ungrouped: SessionId[]
  saveSessionOrder: (accountKey: string, order: readonly string[]) => void
  pickOrder: (mode: SessionOrderBy) => void
  pickGroup: (mode: SessionGroupBy) => void
  pickFilter: (filter: ArchivedFilter) => void
  leaveArchivedOnly: () => void
} {
  const { useStore, actions, list, workspaces, source, currentBlank, archivedEmptyIds } = inputs
  const { taskIds } = source
  const tasks = section === 'tasks'
  const groupBy = useStore(s => (tasks ? s.tasks : s)?.groupBy ?? 'workspace')
  const orderBy = useStore(s => (tasks ? s.tasks : s)?.orderBy ?? 'updated')
  const archivedFilter = useStore(s => (tasks ? s.tasks : s)?.archivedFilter ?? 'default')
  const saved = useStore(s => (tasks ? s.tasks : s)?.sessionOrderByAccount)
  const rowState = useMemo(() => ({ ...source.rowState, archivedFilter }), [source.rowState, archivedFilter])
  const flatKey = tasks ? TASK_FLAT_ORDER_KEY : FLAT_SESSION_ORDER_KEY
  const orders = useMemo(() => sectionOrders(source, section, orderBy, saved, currentBlank),
    [source, section, orderBy, saved, currentBlank])
  const orderedWorkspaces = useMemo(() => {
    const archived = tasks && archivedFilter === 'default' ? new Set(rowState.archivedSessionIds) : undefined
    return workspaces.filter((item) => {
      if (sectionForWorkspace(item) !== section) return false
      // Use Host membership before sorting, which may omit Sessions awaiting a summary.
      if (!archived) return true
      if (!item.sessionIds.length) return !archivedEmptyIds.has(item.workspaceId)
      return item.sessionIds.some(id => !archived.has(id))
    }).map(item => ({ ...item, sessionIds: orders[item.workspaceId] ?? item.sessionIds }))
  }, [workspaces, section, orders, tasks, archivedFilter, rowState.archivedSessionIds, archivedEmptyIds])
  const catalog = useMemo(() => ({ ...list, ids: list.ids.filter(id => taskIds.has(id) === tasks) }), [list, taskIds, tasks])
  const pinned = useMemo(() => pinnedSectionMembers(catalog, rowState), [catalog, rowState])
  const flat = useMemo(() => orders[flatKey] ?? [], [orders, flatKey])
  const ordinary = useMemo(() => flat.filter(id => taskIds.has(id) === tasks && !pinned.has(id)), [flat, taskIds, tasks, pinned])
  const saveSessionOrder = useCallback((accountKey: string, order: readonly string[]): void => {
    actions.setSessionOrder(accountKey, order, orders, section)
  }, [actions, orders, section])
  const pickOrder = useCallback((mode: SessionOrderBy): void => {
    actions.setOrderBy(mode, orders, section)
  }, [actions, orders, section])
  const pickGroup = useCallback((mode: SessionGroupBy): void => { actions.setGroupBy(mode, section) }, [actions, section])
  const pickFilter = useCallback((filter: ArchivedFilter): void => { actions.setArchivedFilter(filter, section) }, [actions, section])
  const leaveArchivedOnly = useCallback((): void => { pickFilter('default') }, [pickFilter])
  return useMemo(() => ({
    groupBy, orderBy, archivedFilter, rowState, flatKey, flat, ordinary, pinned, catalog, orderedWorkspaces,
    ungrouped: orders[UNGROUPED_KEY] ?? [], saveSessionOrder, pickOrder, pickGroup, pickFilter, leaveArchivedOnly,
  }), [groupBy, orderBy, archivedFilter, rowState, flatKey, flat, ordinary, pinned, catalog, orderedWorkspaces,
    orders, saveSessionOrder, pickOrder, pickGroup, pickFilter, leaveArchivedOnly])
}
