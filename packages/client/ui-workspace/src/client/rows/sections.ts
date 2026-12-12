/** Project the existing Workspace inventory into independent sidebar trees. */
import { useEffect, useState } from 'react'
import type { WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { taskDay } from '../task-days.ts'
import { owningParentFolder, UNGROUPED_KEY, type GroupNode } from '../tree.ts'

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
 * @param nest - Whether to honor folder ancestry within each tree.
 * @param today - Local calendar reference in milliseconds.
 * @returns Tree membership and parents, independent of Session activity.
 */
export function workspaceTrees(workspaces: readonly WorkspaceView[], nest: boolean, today: number): {
  buckets: Map<string, WorkspaceView[]>
  treeKey: (id: string) => string
  parents: Map<string, WorkspaceId | undefined>
} {
  const buckets = new Map<string, WorkspaceView[]>()
  const keys = new Map<string, string>([[UNGROUPED_KEY, 'recent']])
  for (const workspace of workspaces) {
    const day = taskDay(workspace, today)
    if (day !== undefined) keys.set(workspace.workspaceId, day)
    const key = day ?? 'projects'
    const bucket = buckets.get(key)
    if (bucket) bucket.push(workspace)
    else buckets.set(key, [workspace])
  }
  const parents = new Map<string, WorkspaceId | undefined>()
  if (nest) {
    for (const bucket of buckets.values()) {
      const ids = new Map(bucket.map(workspace => [workspace.path, workspace.workspaceId]))
      const paths = [...ids.keys()]
      for (const workspace of bucket) {
        const path = owningParentFolder(workspace.path, paths)
        if (path !== undefined) parents.set(workspace.workspaceId, ids.get(path))
      }
    }
  }
  return { buckets, treeKey: (id: string) => keys.get(id) ?? 'projects', parents }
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
