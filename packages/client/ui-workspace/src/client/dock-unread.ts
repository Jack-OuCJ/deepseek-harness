/** Publishes the workspace's unread Session count to the macOS Desktop shell. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-status/client'
import { sessionVisible } from './tree.ts'

type DesktopDockGlobal = typeof globalThis & {
  readonly dshDesktop?: { readonly setDockUnreadCount?: (count: number) => void }
}

/**
 * Publish distinct unread Sessions eligible for the default sidebar list, regardless of its current filter or expansion.
 * Clear the badge when reading state is unavailable or the contribution unloads. No-op without the native bridge.
 * @param ctx - Workspace plugin context with the Session catalog, reading state, and Workspace list.
 */
export function installDockUnreadBadge(ctx: Context): void {
  const setDockUnreadCount = (globalThis as DesktopDockGlobal).dshDesktop?.setDockUnreadCount
  if (setDockUnreadCount === undefined) return
  const status = ctx.uiSession.sessionStatus
  const { list: sessions } = ctx.sessions
  const { list: workspaces } = ctx.workspaces
  ctx.effect(() => {
    let published: number | undefined
    const publish = (): void => {
      const catalog = sessions.getSnapshot()
      const workspace = workspaces.getSnapshot()
      let count = 0
      if (status.readingReady.getSnapshot() && catalog.phase === 'ready' && workspace.phase === 'ready') {
        const archived = new Set(workspace.archivedSessionIds)
        for (const [id, state] of status.getSnapshot()) {
          if (!state.completionUnread) continue
          const session = catalog.byId[id]
          if (session !== undefined && sessionVisible(session, undefined, archived, 'default')) count++
        }
      }
      if (published === count) return
      setDockUnreadCount(count)
      published = count
    }
    const disposers = [sessions.subscribe(publish), workspaces.subscribe(publish), status.subscribe(publish),
      status.readingReady.subscribe(publish)]
    publish()
    return () => {
      for (const dispose of disposers) dispose()
      setDockUnreadCount(0)
    }
  }, 'ui-workspace: Dock unread badge')
}
