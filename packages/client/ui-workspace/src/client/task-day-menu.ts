/** Register the date heading action and keep one confirmation active until cancellation or settlement. */
import type { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { IWorkspaces, WorkspaceArchiveError } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { taskDayLabel, taskDayTargets } from './task-days.ts'
import type { RowToast, TaskDayRequest, TaskDayTarget, WorkspaceBrowserInjected, WorkspaceViewStoreHandle } from './contract/slots.ts'

function failureReason(error: unknown): Extract<RowToast, { kind: 'taskDayArchiveFailed' }>['reason'] {
  // Client bundles do not share the WorkspaceArchiveError constructor.
  if (!(error instanceof Error) || error.name !== 'WorkspaceArchiveError') return 'failed'
  switch ((error as WorkspaceArchiveError).rpcError.code) {
    case 'remote-access/denied': return 'denied'
    case 'workspace/archive-check-failed': return 'checkFailed'
    case 'workspace/archive-write-failed': return 'writeFailed'
    default: return 'failed'
  }
}

/**
 * Bind the task day action to the shared context menu and archive icon.
 * @param ctx - Workspace plugin context that owns the registration.
 * @param workspaces - Host Workspace mirror.
 * @param view - Shared sidebar preferences.
 * @param notify - Publish outcomes to the shared overlay.
 * @returns The confirmation source and its cancel and submit actions.
 */
export function registerTaskDayMenu(
  ctx: Context, workspaces: Pick<IWorkspaces, 'list' | 'archiveIdleSessions'>,
  view: ReturnType<WorkspaceViewStoreHandle['create']>, notify: (toast: RowToast) => void,
): {
  taskDayRequest: WorkspaceBrowserInjected['hooks']['taskDayRequest']
  settleTaskDay: WorkspaceBrowserInjected['settleTaskDay']
  archiveTaskDay: WorkspaceBrowserInjected['archiveTaskDay']
} {
  const taskDayRequest = createSnapshotStore<TaskDayRequest | null>(null)
  const members = (target: TaskDayTarget, today: number) =>
    taskDayTargets(target.key, today, workspaces.list.getSnapshot(), view.getSnapshot().archivedEmptyTasks)
  const permitted = (targets: TaskDayRequest['workspaces']) => targets.every(({ workspaceId }) =>
    ctx.remoteAccess.source('workspace', workspaceId, 'workspace/archiveIdleSessions').getSnapshot())
  ctx.effect(() => ctx.contextMenus.register({
    id: 'workspace.archiveTaskDay', target: 'taskDay', order: 100,
    resolve: (target) => {
      const targets = members(target, Date.now())
      if (!permitted(targets)) return []
      return [{
        id: 'archiveTaskDay', label: ctx.locale.bind('workspace')('archiveDay.menu'), icon: { key: 'workspace.archive' },
        disabled: targets.length === 0 || taskDayRequest.getSnapshot() !== null,
        run: () => {
          if (taskDayRequest.getSnapshot() !== null) return
          const today = Date.now()
          const current = members(target, today)
          if (!current.length || !permitted(current)) return
          taskDayRequest.set({ day: taskDayLabel(target.key, today, ctx.locale.bind('workspace')), workspaces: current, pending: false })
        },
      }]
    },
  }), 'workspace: archive task day menu action')
  ctx.effect(() => () => { taskDayRequest.set(null) }, 'workspace: invalidate task day confirmation')
  const settleTaskDay = (): void => {
    if (!taskDayRequest.getSnapshot()?.pending) taskDayRequest.set(null)
  }
  const archiveTaskDay = async (request: TaskDayRequest): Promise<void> => {
    if (request.pending || taskDayRequest.getSnapshot() !== request) return
    const targets = request.workspaces
    if (!permitted(targets)) {
      taskDayRequest.set(null)
      notify({ kind: 'taskDayArchiveFailed', workspaces: targets.length, reason: 'denied' })
      return
    }
    const pending = { ...request, pending: true }
    taskDayRequest.set(pending)
    let result
    try {
      result = await workspaces.archiveIdleSessions(targets)
    } catch (error: unknown) {
      if (taskDayRequest.getSnapshot() !== pending) return
      taskDayRequest.set(null)
      console.warn('Task archive request failed:', error)
      notify({ kind: 'taskDayArchiveFailed', workspaces: targets.length, reason: failureReason(error) })
      return
    }
    if (taskDayRequest.getSnapshot() !== pending) return
    taskDayRequest.set(null)
    const changed = new Set(result.changedWorkspaceIds)
    const archived = new Set(result.newlyArchivedSessionIds)
    const completed = targets.filter(target => !changed.has(target.workspaceId) && target.sessionIds.every(id => archived.has(id)))
    const empty = completed.filter(target => target.sessionIds.length === 0).map(target => target.workspaceId)
    if (empty.length) view.actions.archiveEmptyTasks(empty)
    notify({
      kind: 'taskDayArchived', workspaces: completed.length, sessions: archived.size,
      active: result.activeSessionIds.length, changed: changed.size,
    })
  }
  return { taskDayRequest, settleTaskDay, archiveTaskDay }
}
