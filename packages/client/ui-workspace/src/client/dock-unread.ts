/** Publishes the workspace's unread Session count to the macOS Desktop shell. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { sessionVisible } from './tree.ts'

/** A synchronous exclusion rule for the native count, not the shared reading state. */
interface DockUnreadFilter {
  /**
   * @param id - An unread Session eligible for the default sidebar.
   * @returns Whether to omit it from the badge.
   */
  excludes(id: SessionId): boolean
  /**
   * @param changed - Notify after the rule's decisions change.
   * @returns Unsubscribe from changes.
   */
  subscribe(changed: () => void): () => void
}

/** A Session is excluded if any registered rule excludes it. */
export interface DockUnreadFilters {
  /**
   * A failed subscription rejects registration. A throwing rule is logged and skipped for that Session.
   * Cleanup errors are logged after detaching the rule.
   * @param filter - Observable exclusion rule owned by the contributing plugin.
   * @returns Remove the rule and refresh the badge.
   */
  register(filter: DockUnreadFilter): () => void
}

type DesktopDockGlobal = typeof globalThis & {
  readonly dshDesktop?: { readonly setDockUnreadCount?: (count: number) => void }
}

/**
 * Publish distinct unread Sessions eligible for the default sidebar list, regardless of its current filter or expansion.
 * Clear the badge when reading state is unavailable or the contribution unloads. No-op without the native bridge.
 * @param ctx - Workspace plugin context with the Session catalog, reading state, and Workspace list.
 * @returns The filter registry, or undefined on clients without a Dock bridge.
 */
export function installDockUnreadBadge(ctx: Context): DockUnreadFilters | undefined {
  const setDockUnreadCount = (globalThis as DesktopDockGlobal).dshDesktop?.setDockUnreadCount
  if (setDockUnreadCount === undefined) return
  const status = ctx.uiSession.sessionStatus
  const { list: sessions } = ctx.sessions
  const { list: workspaces } = ctx.workspaces
  const filters: { excludes(id: SessionId): boolean; dispose(): void }[] = []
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
        if (session === undefined || !sessionVisible(session, undefined, archived, 'default')) continue
        if (!filters.some(filter => filter.excludes(id))) count++
      }
    }
    if (published === count) return
    setDockUnreadCount(count)
    published = count
  }
  ctx.effect(() => {
    const disposers = [sessions.subscribe(publish), workspaces.subscribe(publish), status.subscribe(publish),
      status.readingReady.subscribe(publish)]
    publish()
    return () => {
      for (const dispose of disposers) dispose()
      for (const entry of filters.splice(0)) entry.dispose()
      setDockUnreadCount(0)
    }
  }, 'ui-workspace: Dock unread badge')
  return {
    register(filter) {
      let active = false
      const unsubscribe = filter.subscribe(() => { if (active) publish() })
      const entry = {
        excludes(id: SessionId) {
          try { return filter.excludes(id) } catch (error) {
            console.warn('Dock unread filter failed; ignoring its exclusion for this Session:', error)
            return false
          }
        },
        dispose() {
          active = false
          try { unsubscribe() } catch (error) {
            console.warn('Dock unread filter detached but unsubscribe failed:', error)
          }
        },
      }
      filters.push(entry)
      active = true
      const remove = () => {
        const index = filters.indexOf(entry)
        if (index < 0) return false
        filters.splice(index, 1)
        entry.dispose()
        return true
      }
      try { publish() } catch (error) {
        remove()
        throw error
      }
      return () => { if (remove()) publish() }
    },
  }
}
