/** Calendar grouping and labels for task Workspaces in the sidebar. */

import type { WorkspaceArchiveTarget, WorkspaceId, WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { WorkspaceBrowserProps } from './contract/slots.ts'

/** Workspace sections remain stable across date groups and view options. */
export type WorkspaceSection = 'projects' | 'tasks'

const TASK_PREFIX = '[Agent]'

/**
 * Classify a Workspace independently of Session visibility or calendar grouping.
 * @param workspace - Current Workspace from the registry snapshot.
 * @returns The section that owns its Sessions.
 */
export function sectionForWorkspace(workspace: Pick<WorkspaceView, 'title'>): WorkspaceSection {
  return workspace.title.startsWith(TASK_PREFIX) ? 'tasks' : 'projects'
}

/**
 * Use the selected directory name even if its canonical target belongs to another section.
 * @param title - Chosen directory's display name.
 * @param section - Requested sidebar section. Omit for the unscoped picker.
 * @returns A title override, or undefined to use the Host's directory name.
 */
export function initialWorkspaceTitle(title: string, section?: WorkspaceSection): string | undefined {
  if (section === undefined) return undefined
  if (sectionForWorkspace({ title }) === section) return title
  const prefix = section === 'tasks' ? TASK_PREFIX : '[Project]'
  return `${prefix} ${title}`
}

function localDayKey(instant: number, offset: number): string {
  const local = new Date(instant)
  // Shift the local calendar date in UTC so daylight saving cannot change the day.
  const calendar = new Date(0)
  calendar.setUTCFullYear(local.getFullYear(), local.getMonth(), local.getDate() + offset)
  return calendar.toISOString().slice(0, 10).replaceAll('-', '')
}

function isoDay(key: string): string {
  return `${key.slice(0, 4)}-${key.slice(4, 6)}-${key.slice(6)}`
}

function parentDay(path: string): string | undefined {
  const windows = /^[a-z]:[/\\]/i.test(path) || path.startsWith('\\\\')
  const parent = path.split(windows ? /[\\/]+/ : /\/+/).filter(Boolean).at(-2)
  if (parent === undefined || !/^\d{8}$/.test(parent)) return undefined
  const iso = isoDay(parent)
  const date = new Date(iso)
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== iso) return undefined
  return parent
}

/**
 * Get today's calendar date in the browser's time zone.
 * @param today - current Unix time in milliseconds.
 * @returns a sortable YYYYMMDD key.
 */
export function todayKey(today: number): string {
  return localDayKey(today, 0)
}

/**
 * Date a task Workspace by its immediate parent folder, or by its local creation date for older layouts.
 * @param workspace - Workspace whose title and path identify the task.
 * @param today - current Unix time in milliseconds.
 * @returns undefined for titles without the `[Agent]` prefix, `earlier` before the last seven local
 * calendar days, or the actual YYYYMMDD key (including dates ahead of the browser's calendar).
 */
export function taskDay(workspace: WorkspaceView, today: number): string | undefined {
  if (sectionForWorkspace(workspace) !== 'tasks') return undefined
  const day = parentDay(workspace.path) ?? localDayKey(Date.parse(workspace.createdAt), 0)
  return day < localDayKey(today, -6) ? 'earlier' : day
}

/**
 * Capture unarchived members before applying any sidebar projection.
 * @param key - Calendar group of the clicked heading.
 * @param today - Current local calendar reference in milliseconds.
 * @param snapshot - Latest Host inventory, including Sessions without loaded summaries.
 * @param archivedEmptyTasks - Empty task Workspaces hidden by this browser.
 * @returns The titles, main directories and unarchived members the Host checks against the preview.
 */
export function taskDayTargets(
  key: string, today: number, snapshot: WorkspaceSnapshot, archivedEmptyTasks: readonly WorkspaceId[] | undefined,
): WorkspaceArchiveTarget[] {
  if (snapshot.phase !== 'ready' || snapshot.state === 'loading') return []
  const archivedEmptyIds = new Set(archivedEmptyTasks)
  const archived = new Set(snapshot.archivedSessionIds)
  const targets: WorkspaceArchiveTarget[] = []
  for (const workspace of snapshot.items) {
    if (taskDay(workspace, today) !== key) continue
    const { workspaceId, title, sessionIds } = workspace
    const ids = sessionIds.filter(id => !archived.has(id))
    if (!ids.length && (sessionIds.length || archivedEmptyIds.has(workspaceId))) continue
    targets.push({ workspaceId, title, mainDirectory: workspace.path, sessionIds: ids })
  }
  return targets
}

/**
 * Label a task date using the sidebar language and the browser's local calendar.
 * @param key - `earlier` or a YYYYMMDD key from {@link taskDay}.
 * @param today - current Unix time in milliseconds.
 * @param t - the workspace namespace's translator.
 * @returns Today, Yesterday, Earlier, or a localized month and day.
 */
export function taskDayLabel(key: string, today: number, t: WorkspaceBrowserProps['t']): string {
  if (key === 'earlier') return t('date.earlier')
  if (key === todayKey(today)) return t('date.today')
  if (key === localDayKey(today, -1)) return t('date.yesterday')
  return new Intl.DateTimeFormat(t('date.locale'), { month: 'short', day: 'numeric', timeZone: 'UTC' })
    .format(new Date(isoDay(key)))
}
