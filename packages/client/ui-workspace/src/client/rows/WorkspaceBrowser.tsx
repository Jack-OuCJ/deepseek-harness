/**
 * Renders workspace browsing and search in the sidebar. Rail actions request expansion from the shell. The
 * shared picker owns the add flow and errors, and Session row actions come from registered contributions.
 * @see [Header actions](../../../README.md#header-actions)
 */
import {
  Component, type ComponentProps, createRef, type CSSProperties, type ReactNode, type RefObject,
  useCallback, useEffect, useMemo, useRef, useState,
} from 'react'
import clsx from 'clsx'
import { WorkspaceDialogs } from './WorkspaceDialogs.tsx'
import { TaskDayArchive } from './TaskDayArchive.tsx'
import {
  AnimatedRows, HoverCardGroup, IconArchiveCheckOutlineRegular, IconArchiveOffOutlineRegular, IconArchiveOutlineRegular,
  IconChevronDownOutlineRegular, IconChevronRightOutlineRegular, IconChevronUpOutlineRegular,
  IconChevronsUpDownOutlineRegular, IconClockOutlineRegular, IconCloseFillRegular,
  IconFlatListOutlineRegular, IconFolderCloseRegular, IconProjectAddOutlineRegular,
  IconQueueOutlineRegular, IconSearchOutlineRegular, IconSlidersTwoOutlineRegular,
  IconWorkspaceTreeOutlineRegular, Menu, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  SessionListState, SessionSearchArchived, SessionSearchFrame, SessionSearchItem,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { DirectoryFlowOwnerProps, WorkspaceBrowserProps } from '../contract/slots.ts'
import type { ArchivedFilter, GroupNode, SearchArchiveFilter, SessionNode, SessionOrderBy, SessionRowState } from '../tree.ts'
import {
  currentRowSessionId, deriveFlat, deriveGroups, deriveSearchResults, matchSessionMetadata, sessionSearchIndex, owningGroupKey,
  pinCurrentBlank, UNGROUPED_KEY,
} from '../tree.ts'
import { ProjectRowItem, SessionNodeItem } from './Rows.tsx'
import { SearchResultItem } from './SearchResultItem.tsx'
import { pinOrderSource } from '../pin-order.ts'
import { TASK_FLAT_ORDER_KEY, SIDEBAR_SECTIONS, type SessionGroupBy, type SidebarSection } from '../stores.ts'
import { taskDayLabel, todayKey, type WorkspaceSection } from '../task-days.ts'
import { useSectionDrag } from './section-drag.ts'
import { sectionGroups, useCalendarDay, useSectionView, workspaceTrees } from './sections.ts'
import { WorkspacePickFlow, type WorkspacePickFlowHandle } from '../WorkspacePicker.tsx'
import css from './WorkspaceBrowser.module.css'

/** Pause between the latest keystroke and a Host content-search request. */
const SEARCH_DEBOUNCE_MS = 150
/** `session.searchStream` wire bound, measured in JavaScript UTF-16 code units. */
const SEARCH_QUERY_MAX_CODE_UNITS = 500
/** Non-blank Session rows visible per Workspace while no Session raises its watermark. */
const SESSION_WATERMARK_BASE = 5
/** Highest watermark that attention-bearing Sessions raise automatically; Show more and search reveals may exceed it. */
const SESSION_WATERMARK_AUTO_MAX = 50

/** Show the blank row plus the first `watermark` non-blank rows, in list order. */
function watermarkRows(sessions: readonly SessionNode[], watermark: number): {
  rows: readonly SessionNode[]
  hiddenCount: number
} {
  let count = 0
  const rows = sessions.filter((session) => {
    if (session.blank) return true
    count += 1
    return count <= watermark
  })
  return { rows, hiddenCount: sessions.length - rows.length }
}

/**
 * Smallest watermark that covers every non-blank row within the automatic maximum that is running, has a running
 * child, awaits the user, carries an unread completion, or is current, and the reveal target at any position.
 */
function requiredWatermark(
  sessions: readonly SessionNode[],
  current: SessionId | undefined,
  revealSessionId: SessionId | undefined,
): number {
  let index = 0
  let required = 0
  for (const session of sessions) {
    if (session.blank) continue
    index += 1
    const attention = index <= SESSION_WATERMARK_AUTO_MAX && (
      session.running || session.runningSubagentCount > 0 || session.pendingInteraction !== undefined
      || session.completed || session.id === current
    )
    if (attention || session.id === revealSessionId) required = index
  }
  return required
}

/** Raise each listed group's watermark to its requirement; returns `marks` itself when nothing rises. */
function raiseWatermarks(
  marks: Readonly<Record<string, number>>,
  required: ReadonlyMap<string, number>,
): Readonly<Record<string, number>> {
  let raised = marks
  for (const [key, watermark] of required) {
    if (watermark > (raised[key] ?? SESSION_WATERMARK_BASE)) raised = { ...raised, [key]: watermark }
  }
  return raised
}

/** Keep controlled input and RPC payload inside the session.searchStream wire contract. */
function sanitizeSearchQuery(value: string): string {
  const withoutNul = value.replaceAll('\0', '')
  if (withoutNul.length <= SEARCH_QUERY_MAX_CODE_UNITS) return withoutNul
  let end = SEARCH_QUERY_MAX_CODE_UNITS
  const last = withoutNul.charCodeAt(end - 1)
  const next = withoutNul.charCodeAt(end)
  if (last >= 0xD800 && last <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) end--
  return withoutNul.slice(0, end)
}

/**
 * Accept the native drag at document level while a row drag is active: row
 * hover still owns the insertion marker, and releasing outside the list must
 * not be rendered as a rejected drop before dragend commits that last marker.
 */
function useNativeDragAcceptance(active: boolean): void {
  useEffect(() => {
    if (!active) return
    const acceptDrag = (event: DragEvent): void => {
      event.preventDefault()
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'move'
    }
    const acceptDrop = (event: DragEvent): void => { event.preventDefault() }
    document.addEventListener('dragover', acceptDrag)
    document.addEventListener('drop', acceptDrop)
    return () => {
      document.removeEventListener('dragover', acceptDrag)
      document.removeEventListener('drop', acceptDrop)
    }
  }, [active])
}

/** Grouping, ordering, and archived-filter menu; own open state so it resets with the wide chrome. */
function ViewOptionsMenu({ section, renderSlot, groupBy, orderBy, archivedFilter, onGroupPick, onOrderPick, onArchivedFilterPick, t }: PropsRenderSlots<'sidebar.workspaces.section.menu.item'> & {
  section: WorkspaceSection
  groupBy: SessionGroupBy
  orderBy: SessionOrderBy
  archivedFilter: ArchivedFilter
  onGroupPick: (mode: SessionGroupBy) => void
  onOrderPick: (mode: SessionOrderBy) => void
  onArchivedFilterPick: (filter: ArchivedFilter) => void
  t: WorkspaceBrowserProps['t']
}) {
  const [open, setOpen] = useState(false)
  const label = t(section === 'tasks' ? 'viewOptions.tasks' : 'viewOptions.label')
  const closeOptions = useCallback((): void => { setOpen(false) }, [])
  const selectOption = useCallback((id: string): void => {
    if (id === 'workspace' || id === 'workspace-tree' || id === 'flat') onGroupPick(id)
    else if (id === 'manual' || id === 'updated') onOrderPick(id)
    else if (id === 'hide-archived') onArchivedFilterPick('default')
    else if (id === 'show-archived') onArchivedFilterPick('show')
    else if (id === 'only-archived') onArchivedFilterPick('only')
    setOpen(false)
  }, [onArchivedFilterPick, onGroupPick, onOrderPick])
  return (
    <Menu
      open={open}
      onClose={closeOptions}
      items={[
        { type: 'label' as const, id: 'group-by', text: t('groupBy.label') },
        { id: 'workspace', label: t('groupBy.workspace'), icon: <IconFolderCloseRegular /> },
        { id: 'workspace-tree', label: t('groupBy.workspaceTree'), icon: <IconWorkspaceTreeOutlineRegular /> },
        { id: 'flat', label: t('groupBy.flat'), icon: <IconFlatListOutlineRegular /> },
        { type: 'separator' as const, id: 'order-by-separator' },
        { type: 'label' as const, id: 'order-by', text: t('orderBy.label') },
        { id: 'manual', label: t('orderBy.manual'), icon: <IconChevronsUpDownOutlineRegular /> },
        { id: 'updated', label: t('orderBy.updated'), icon: <IconClockOutlineRegular /> },
        { type: 'separator' as const, id: 'archived-filter-separator' },
        { type: 'label' as const, id: 'filter-by', text: t('filterBy.label') },
        { id: 'hide-archived', label: t('viewOptions.hideArchived'), icon: <IconArchiveOffOutlineRegular /> },
        { id: 'show-archived', label: t('viewOptions.showArchived'), icon: <IconQueueOutlineRegular /> },
        { id: 'only-archived', label: t('viewOptions.onlyArchived'), icon: <IconArchiveCheckOutlineRegular /> },
      ]}
      selectedIds={[
        groupBy,
        orderBy,
        { default: 'hide-archived', show: 'show-archived', only: 'only-archived' }[archivedFilter],
      ]}
      onSelect={selectOption}
      align="end"
      dense
      listClassName={css.viewOptionsMenu}
      // Portal: the section header clips overflow, so an in-place list would
      // be cut off at the header's bounds.
      portal
      anchor={(
        <Tooltip label={label} side="bottom" delayMs={500} portal>
          <button
            type="button"
            className={clsx(css.iconButton, css.wide)}
            aria-label={label}
            onClick={() => { setOpen(v => !v) }}
          >
            <IconSlidersTwoOutlineRegular />
          </button>
        </Tooltip>
      )}
    >
      {renderSlot('sidebar.workspaces.section.menu.item', { section, close: closeOptions })}
    </Menu>
  )
}

/** In-flight root-row drag: source identity plus the current insert marker. */
interface DragState {
  /** Workspace id, or {@link UNGROUPED_KEY} for the browser-local loose-session account. */
  accountKey: string
  sessionId: SessionNode['id']
  /** Row the marker sits on and which half (insert above/below it). */
  over: { id: SessionNode['id']; half: 'before' | 'after' } | null
}

/** Apply a visible drop to the complete account without removing hidden members. */
function sessionDragOrder(
  order: readonly SessionId[],
  rows: readonly SessionNode[],
  drag: DragState,
  over: NonNullable<DragState['over']>,
): SessionId[] | undefined {
  const source = rows.find(row => row.id === drag.sessionId)
  const target = rows.find(row => row.id === over.id)
  if (source === undefined || target === undefined || source.blank
    || source.id === target.id || !order.includes(source.id)) return
  const sourceIndex = rows.findIndex(row => row.id === source.id)
  const withoutSource = rows.filter(row => row.id !== source.id)
  const insertAt = withoutSource.findIndex(row => row.id === target.id) + (over.half === 'after' ? 1 : 0)
  if (insertAt === sourceIndex) return
  const next = order.filter(id => id !== source.id)
  const targetIndex = next.indexOf(target.id)
  if (targetIndex === -1) return
  next.splice(targetIndex + (over.half === 'after' ? 1 : 0), 0, source.id)
  return pinCurrentBlank(next, rows.find(row => row.blank)?.id)
}

/** In-flight Workspace-row drag: source identity plus the current marker. */
interface WorkspaceDragState {
  workspaceId: WorkspaceId
  over: { id: WorkspaceId; half: 'before' | 'after' } | null
}

/** Resolve an insertion side across the Workspace header, descendants, and Sessions. */
function workspaceGroupHalf(e: { clientY: number; currentTarget: HTMLElement }): 'before' | 'after' {
  const rect = e.currentTarget.getBoundingClientRect()
  return e.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
}

type SessionTreeProps = Pick<
  WorkspaceBrowserProps,
  'startSession' | 'open' | 'preload' | 'renderFactorySlot' | 'useContextMenuOpener' | 'useContextMenu'
  | 'insertWorkspaceBefore' | 't' | 'usePanelInfo'
  | 'useSessionAccess' | 'useWorkspaceAccess'
> & PropsRenderSlots<
  | 'sidebar.workspaces.session.row.action'
  | 'sidebar.workspace.row.trailing'
  | 'sidebar.session.row.trailing'
  | 'sidebar.session.row.leading'
  | 'sidebar.session.row.hover'
> & {
  shortcuts: readonly import('@deepseek-ai/dsh-client-shortcuts/client').ShortcutCatalogEntry[]
  /** Always-mounted Session list snapshot. */
  list: SessionListState
  /** Host account home for POSIX hover-path abbreviation. */
  home?: string | undefined
  /** Workspaces in Host group order with browser-projected Session order. */
  workspaces: readonly WorkspaceView[]
  /** Browser-projected order for Sessions outside every Workspace. */
  ungroupedSessionIds: readonly SessionId[]
  /** Whether the current Workspace stream has a complete Host baseline. */
  workspaceReady: boolean
  /** Grouping, ordering, and filter changes replace the view without row motion. */
  animationResetKey: string
  groups: readonly GroupNode[]
  parents: ReadonlyMap<string, WorkspaceId | undefined>
  section: WorkspaceSection | 'recent'
  treeLabel: string
  revealGroup: string | undefined
  /** Explicit persisted group expansion, including descendants in tree mode. */
  groupExpansion: Readonly<Record<string, boolean>>
  /** Persist one Workspace group's expansion. */
  setGroupExpanded: (key: string, expanded: boolean) => void
  /** Save a drag order and select Manual. */
  setSessionOrder: (accountKey: string, order: readonly string[]) => void
  /** Registry-global pin and archive sets plus the archived-visibility choice. */
  rowState: SessionRowState
  /** Switch the archived filter back to the default hide-archived view. */
  onLeaveArchivedOnly: () => void
  /** Open the rename dialog from a row title double-click. */
  onSessionRenameRequest: (sessionId: SessionNode['id'], currentTitle: string) => void
  /** One Session chosen from search that must be exposed and scrolled into view. */
  revealSessionId?: SessionId | undefined
  /** Acknowledge that the chosen Session row has been revealed. */
  onSessionRevealed: (sessionId: SessionId) => void
}

/** The list-empty placeholder — a glyph over the text; the archived-only view names its filter and offers the way back. */
function EmptySessions({ rowState, onLeaveArchivedOnly, t }: Pick<SessionTreeProps, 'rowState' | 'onLeaveArchivedOnly' | 't'>) {
  const archivedOnly = rowState.archivedFilter === 'only'
  return (
    <div className={css.emptyState} data-row-key="empty">
      {archivedOnly ? <IconArchiveOutlineRegular size={24} /> : <IconQueueOutlineRegular size={24} />}
      <div>{archivedOnly ? t('empty.noneArchived') : t('empty.none')}</div>
      {archivedOnly && (
        <button type="button" className={css.emptyAction} onClick={onLeaveArchivedOnly}>
          {t('empty.viewOthers')}
        </button>
      )}
    </div>
  )
}

/**
 * Whether one Workspace key sits inside a group root, following the nesting map.
 * @param parents - parent Workspace of each key; an absent entry ends the chain.
 * @param key - Workspace key to test.
 * @param root - group key the chain must reach.
 * @returns true when `key` is `root` or nested below it.
 */
function withinGroupOf(parents: ReadonlyMap<string, WorkspaceId | undefined>, key: string, root: string): boolean {
  for (let owner: string | undefined = key; owner !== undefined; owner = parents.get(owner)) {
    if (owner === root) return true
  }
  return false
}

/** One project row of the tree, bound to the group it expands and creates Sessions in. */
function GroupProjectRow({ group, parents, dropWatermarks, setGroupExpanded, startSession, ...rest }:
Omit<ComponentProps<typeof ProjectRowItem>, 'group' | 'onToggle' | 'onCreate'> & {
  readonly group: GroupNode
  readonly parents: ReadonlyMap<string, WorkspaceId | undefined>
  readonly dropWatermarks: (drop: (key: string) => boolean) => void
  readonly setGroupExpanded: (key: string, expanded: boolean) => void
  readonly startSession: (workspaceId: WorkspaceId) => void
}) {
  const toggle = useCallback((): void => {
    if (group.expanded) dropWatermarks(key => withinGroupOf(parents, key, group.key))
    setGroupExpanded(group.key, !group.expanded)
  }, [dropWatermarks, group.expanded, group.key, parents, setGroupExpanded])
  const create = useCallback((workspaceId: WorkspaceId): void => {
    setGroupExpanded(group.key, true)
    startSession(workspaceId)
  }, [group.key, setGroupExpanded, startSession])
  return <ProjectRowItem {...rest} group={group} onToggle={toggle} onCreate={create} />
}

/** One section or day owns a tree, its row drags and its Session watermarks. */
function SessionTree({
  list, startSession, open, preload, workspaces, ungroupedSessionIds,
  rowState, onLeaveArchivedOnly, groups, parents, section, treeLabel, revealGroup,
  workspaceReady, animationResetKey, usePanelInfo, useSessionAccess, useWorkspaceAccess,
  onSessionRenameRequest,
  renderSlot, renderFactorySlot, useContextMenuOpener, useContextMenu,
  insertWorkspaceBefore,
  groupExpansion, setGroupExpanded,
  setSessionOrder, home, t,
  revealSessionId, onSessionRevealed, shortcuts,
}: SessionTreeProps) {
  const recent = section === 'recent'
  const projects = section === 'projects'
  const expandKey = projects ? 'sessions.expandProject' : 'sessions.expand'
  const panelActive = usePanelInfo(info => info.activePanelId !== null)
  const current = panelActive ? undefined : currentRowSessionId(list)
  const revealSession = useCallback((node: SessionNode): void => { onSessionRevealed(node.id) }, [onSessionRevealed])
  // Per-group raised watermarks; an absent key means the base watermark.
  const [storedWatermarks, setStoredWatermarks] = useState<Readonly<Record<string, number>>>({})
  // Advances on user-driven watermark changes so AnimatedRows settles them; automatic raises animate.
  const [watermarkMotionKey, setWatermarkMotionKey] = useState(0)
  // Transient drag marker state; the selected mode owns the resulting order.
  const [drag, setDrag] = useState<DragState | null>(null)
  const sessionDropCommitted = useRef(false)
  const [workspaceDrag, setWorkspaceDrag] = useState<WorkspaceDragState | null>(null)
  const workspaceDropCommitted = useRef(false)
  const nativeDragActive = drag !== null || workspaceDrag !== null
  useNativeDragAcceptance(nativeDragActive)
  const currentGroup = current === undefined || !workspaceReady ? undefined : groups.find(group => group.containsCurrent)?.key
  useEffect(() => {
    if (current === undefined || currentGroup === undefined || Object.hasOwn(groupExpansion, currentGroup)) return
    setGroupExpanded(currentGroup, true)
  }, [current, currentGroup, setGroupExpanded, groupExpansion])
  const currentAncestors = useMemo(() => {
    const keys = new Set<string>()
    for (let key = currentGroup === undefined ? undefined : parents.get(currentGroup); key !== undefined; key = parents.get(key)) {
      keys.add(key)
    }
    return keys
  }, [currentGroup, parents])
  useEffect(() => {
    for (let key = revealGroup; key !== undefined; key = parents.get(key)) {
      if (groupExpansion[key] === false || (key === revealGroup && groupExpansion[key] !== true)) {
        setGroupExpanded(key, true)
      }
    }
  }, [groupExpansion, parents, revealGroup, setGroupExpanded])
  const baselines = new Map(groups.map(group => [group.key, Math.max(SESSION_WATERMARK_BASE, requiredWatermark(
    group.sessions,
    current,
    group.key === revealGroup ? revealSessionId : undefined,
  ))]))
  const foldedKeys = new Set(groups.filter(group => !group.expanded).map(group => group.key))
  const underFoldedAncestor = (key: string): boolean => {
    for (let owner = parents.get(key); owner !== undefined; owner = parents.get(owner)) {
      if (foldedKeys.has(owner)) return true
    }
    return false
  }
  // A group hidden by a folded ancestor keeps its own expansion and rows but must not raise its watermark.
  const requiredWatermarks = new Map([...baselines].filter(([key]) => !underFoldedAncestor(key)))
  const sessionWatermarks = raiseWatermarks(storedWatermarks, requiredWatermarks)
  if (drag !== null) {
    const group = groups.find(candidate => candidate.key === drag.accountKey)
    const visible = group !== undefined && !underFoldedAncestor(group.key)
      && watermarkRows(group.sessions, sessionWatermarks[group.key] ?? SESSION_WATERMARK_BASE).rows
        .some(row => row.id === drag.sessionId)
    // A pin transfer can remove the source or push it below the watermark without dragend.
    if (!visible) setDrag(null)
  }
  // Raising during render keeps the watermark monotonic without committing a lower frame first.
  if (sessionWatermarks !== storedWatermarks) setStoredWatermarks(marks => raiseWatermarks(marks, requiredWatermarks))
  const dropWatermarks = useCallback((drop: (key: string) => boolean): void => {
    if (!Object.keys(storedWatermarks).some(drop)) return
    setStoredWatermarks(marks => Object.fromEntries(Object.entries(marks).filter(([key]) => !drop(key))))
    setWatermarkMotionKey(key => key + 1)
  }, [storedWatermarks])
  const now = Date.now()
  const commitSessionDrag = (activeDrag: DragState, over: NonNullable<DragState['over']>): void => {
    if (sessionDropCommitted.current) return
    sessionDropCommitted.current = true
    setDrag(null)
    const group = groups.find(candidate => candidate.key === activeDrag.accountKey)
    if (group === undefined) return
    if (over.id === activeDrag.sessionId) return
    const accountSessionIds = activeDrag.accountKey === UNGROUPED_KEY
      ? ungroupedSessionIds
      : workspaces.find(workspace => workspace.workspaceId === activeDrag.accountKey)?.sessionIds
    if (accountSessionIds === undefined) return
    const renderedSessions = watermarkRows(group.sessions, sessionWatermarks[group.key] ?? SESSION_WATERMARK_BASE).rows
    const nextOrder = sessionDragOrder(accountSessionIds, renderedSessions, activeDrag, over)
    if (nextOrder !== undefined) setSessionOrder(activeDrag.accountKey, nextOrder)
  }
  const commitWorkspaceDrag = (
    activeDrag: WorkspaceDragState,
    over: NonNullable<WorkspaceDragState['over']>,
  ): void => {
    if (workspaceDropCommitted.current) return
    workspaceDropCommitted.current = true
    setWorkspaceDrag(null)
    const owner = parents.get(activeDrag.workspaceId)
    const siblings = workspaces.filter(workspace => parents.get(workspace.workspaceId) === owner)
    const rowIndex = siblings.findIndex(workspace => workspace.workspaceId === over.id)
    if (rowIndex === -1) return
    const anchor = over.half === 'before' ? over.id : siblings[rowIndex + 1]?.workspaceId
    if (anchor === activeDrag.workspaceId) return
    const sourceIndex = siblings.findIndex(workspace => workspace.workspaceId === activeDrag.workspaceId)
    const anchorIndex = anchor === undefined
      ? siblings.length
      : siblings.findIndex(workspace => workspace.workspaceId === anchor)
    if (sourceIndex !== -1 && (anchorIndex === sourceIndex || anchorIndex === sourceIndex + 1)) return
    insertWorkspaceBefore(activeDrag.workspaceId, anchor).catch((reason: unknown) => {
      console.warn('workspace reorder rejected:', reason)
    })
  }
  const childrenByParent = useMemo(() => {
    const rendered = new Set(groups.map(group => group.key))
    const children = new Map<string | undefined, GroupNode[]>()
    for (const group of groups) {
      // The archived-only view drops empty groups, so an ancestor may be
      // absent; nest under the nearest rendered one.
      let parent = parents.get(group.key)
      while (parent !== undefined && !rendered.has(parent)) parent = parents.get(parent)
      const siblings = children.get(parent)
      if (siblings === undefined) children.set(parent, [group])
      else siblings.push(group)
    }
    return children
  }, [groups, parents])
  const runningGroups = useMemo(() => {
    const running = new Set<string>()
    for (const group of groups) {
      if (!group.running) continue
      for (let key: string | undefined = group.key; key !== undefined; key = parents.get(key)) running.add(key)
    }
    return running
  }, [groups, parents])
  const rootGroups = childrenByParent.get(undefined) ?? []
  const workspaceDropAtListStart = rootGroups[0]?.workspaceId !== undefined
    && workspaceDrag?.over?.id === rootGroups[0].workspaceId
    && workspaceDrag.over.half === 'before'

  const rowKeys: string[] = groups.length === 0 ? ['empty'] : []
  const renderGroup = (group: GroupNode, depth: number): ReactNode => {
    const workspaceId = group.workspaceId
    const children = childrenByParent.get(group.key) ?? []
    const compatibleDrag = workspaceDrag !== null && parents.get(workspaceDrag.workspaceId) === parents.get(group.key)
    const watermark = sessionWatermarks[group.key] ?? SESSION_WATERMARK_BASE
    const collapsed = watermarkRows(group.sessions, baselines.get(group.key) ?? SESSION_WATERMARK_BASE)
    const visible = watermarkRows(group.sessions, watermark)
    const sessionsExpanded = visible.hiddenCount === 0
    const Chevron = sessionsExpanded ? IconChevronUpOutlineRegular : IconChevronDownOutlineRegular
    if (!recent) rowKeys.push(`workspace:${group.key}`)
    const childRows = group.expanded ? children.map(child => renderGroup(child, depth + 1)) : []
    const sessions = visible.rows
    for (const node of sessions) rowKeys.push(`session:${node.id}`)
    if (collapsed.hiddenCount > 0) rowKeys.push(`overflow:${group.key}`)
    const workspaceMarker = workspaceId !== undefined && workspaceDrag?.over?.id === workspaceId
      ? workspaceDrag.over.half
      : null
    const workspaceDragProps = workspaceId === undefined ? undefined : {
      start: () => {
        workspaceDropCommitted.current = false
        setWorkspaceDrag({ workspaceId, over: null })
      },
      end: () => {
        if (workspaceDrag?.over !== null && workspaceDrag?.over !== undefined) {
          commitWorkspaceDrag(workspaceDrag, workspaceDrag.over)
        } else {
          setWorkspaceDrag(null)
        }
        workspaceDropCommitted.current = false
      },
    }
    const hoverWorkspace = workspaceId === undefined || !compatibleDrag
      ? undefined
      : (half: 'before' | 'after') => {
        setWorkspaceDrag(active => active === null
          ? active
          : { ...active, over: { id: workspaceId, half } })
      }
    const dropWorkspace = workspaceId === undefined || !compatibleDrag
      ? undefined
      : (half: 'before' | 'after') => {
        commitWorkspaceDrag(workspaceDrag, { id: workspaceId, half })
      }
    return (
    // Group section: header, descendant Workspaces, and own Session rows. The
    // inter-group breathing room is the section's own margin
    // (WorkspaceBrowser.module.css).
      <div
        key={group.key}
        style={{ '--dsh-workspace-indent': `${depth * 12}px` } as CSSProperties}
        className={clsx(
          css.groupSection,
          workspaceMarker === 'before' && css.workspaceDropBefore,
          workspaceMarker === 'after' && css.workspaceDropAfter,
        )}
        onDragOver={workspaceDrag === null
          ? undefined
          : (e) => {
            e.preventDefault()
            if (hoverWorkspace === undefined && parents.get(group.key) !== undefined) return
            e.stopPropagation()
            if (hoverWorkspace === undefined) {
              e.dataTransfer.dropEffect = 'none'
              if (workspaceDrag.over !== null) setWorkspaceDrag({ ...workspaceDrag, over: null })
            } else {
              e.dataTransfer.dropEffect = 'move'
              hoverWorkspace(workspaceGroupHalf(e))
            }
          }}
        onDrop={workspaceDrag === null
          ? undefined
          : (e) => {
            e.preventDefault()
            if (dropWorkspace === undefined && parents.get(group.key) !== undefined) return
            e.stopPropagation()
            if (dropWorkspace === undefined) {
              workspaceDropCommitted.current = true
              setWorkspaceDrag(null)
            } else {
              dropWorkspace(workspaceGroupHalf(e))
            }
          }}
      >
        {!recent && <GroupProjectRow
          newShortcut={shortcuts.find(row => row.id === 'session.new')}
          group={group}
          renderSlot={renderSlot}
          renderFactorySlot={renderFactorySlot} useContextMenu={useContextMenu} useContextMenuOpener={useContextMenuOpener}
          useWorkspaceAccess={useWorkspaceAccess}
          containsCurrentDescendant={currentAncestors.has(group.key)}
          subtreeRunning={runningGroups.has(group.key)}
          home={home}
          t={t}
          parents={parents}
          dropWatermarks={dropWatermarks}
          setGroupExpanded={setGroupExpanded}
          startSession={startSession}
          drag={workspaceDragProps}
        />}
        {childRows.length > 0 && (
          <div role="group">
            {childRows}
          </div>
        )}
        {sessions.map((node) => {
          // Session drag never leaves its browser-local account.
          const sameGroupDrag = drag !== null && drag.accountKey === group.key
          const normalizeHalf = (half: 'before' | 'after'): 'before' | 'after' =>
            node.blank ? 'after' : half
          const dragProps = {
            start: () => {
              sessionDropCommitted.current = false
              setDrag({ accountKey: group.key, sessionId: node.id, over: null })
            },
            active: sameGroupDrag,
            marker: sameGroupDrag && drag.over?.id === node.id ? drag.over.half : null,
            hover: (half: 'before' | 'after') => {
            /* v8 ignore next -- narrowing guard: Rows gates hover on `active`, which is false while the drag state is null. */
              setDrag(d => (d === null ? d : {
                ...d, over: { id: node.id, half: normalizeHalf(half) },
              }))
            },
            drop: (half: 'before' | 'after') => {
            /* v8 ignore next -- narrowing guard: Rows gates drop on `active`, which is false while the drag state is null. */
              if (drag === null) return
              commitSessionDrag(drag, { id: node.id, half: normalizeHalf(half) })
            },
            end: (claimed: boolean) => {
              if (!claimed && drag?.over !== null && drag?.over !== undefined) commitSessionDrag(drag, drag.over)
              else setDrag(null)
              sessionDropCommitted.current = false
            },
          }
          return (
            <SessionNodeItem
              key={node.id}
              node={node}
              currentId={current}
              now={now}
              onOpen={open}
              preload={preload}
              onRenameRequest={onSessionRenameRequest}
              renderSlot={renderSlot}
              renderFactorySlot={renderFactorySlot} useContextMenu={useContextMenu}
              useContextMenuOpener={useContextMenuOpener}
              onReveal={node.id === revealSessionId && group.key === revealGroup ? revealSession : undefined}
              drag={dragProps}
              home={home}
              useSessionAccess={useSessionAccess}
              t={t}
            />
          )
        })}
        {collapsed.hiddenCount > 0 && (
          <button
            type="button"
            className={clsx(css.sessionOverflowButton, projects && css.projectOverflow)}
            data-row-key={`overflow:${group.key}`}
            aria-expanded={sessionsExpanded}
            onClick={() => {
              if (sessionsExpanded) {
                dropWatermarks(key => key === group.key)
                return
              }
              setStoredWatermarks(marks => ({
                ...marks,
                [group.key]: visible.hiddenCount <= SESSION_WATERMARK_BASE ? Infinity : watermark + SESSION_WATERMARK_BASE,
              }))
              setWatermarkMotionKey(key => key + 1)
            }}
          >
            {projects && <Chevron size={16} aria-hidden="true" />}
            {sessionsExpanded ? t('sessions.collapse') : t(expandKey, { n: visible.hiddenCount })}
          </button>
        )}
      </div>
    )
  }

  const groupRows = rootGroups.map(group => renderGroup(group, 0))
  return (
    <div className={clsx(css.treeBody, css.wide)}>
      {workspaceDropAtListStart && <span className={css.listTopDropIndicator} aria-hidden="true" />}
      <AnimatedRows
        className={clsx(css.list, workspaceDropAtListStart && css.listTopDropActive)}
        role={recent ? 'group' : 'tree'}
        label={treeLabel}
        rowKeys={rowKeys}
        ready={list.phase === 'ready' && workspaceReady && !nativeDragActive}
        resetKey={JSON.stringify([animationResetKey, watermarkMotionKey])}
      >
        {groups.length === 0 && (
          <EmptySessions rowState={rowState} onLeaveArchivedOnly={onLeaveArchivedOnly} t={t} />
        )}
        {groupRows}
      </AnimatedRows>
    </div>
  )
}

/** A flat browsing section with its own drag targets and the shared flat order. */
function FlatList({
  list, sessionIds, rowIds, flatKey, pinnedSection = false, hideWhenEmpty, rowState, onLeaveArchivedOnly,
  useSessionStatus, useSessionAccess, open, preload, onSessionRenameRequest,
  usePanelInfo, setSessionOrder, workspaceReady, animationResetKey,
  revealSessionId, onSessionRevealed, renderSlot, renderFactorySlot, useContextMenuOpener, useContextMenu, home, t,
}: Pick<WorkspaceBrowserProps, 'useSessionStatus'> & Pick<
  SessionTreeProps,
  | 'useSessionAccess'
  | 'open'
  | 'preload'
  | 'onSessionRenameRequest'
  | 'renderSlot'
  | 'renderFactorySlot' | 'useContextMenuOpener' | 'useContextMenu'
  | 'usePanelInfo'
  | 'setSessionOrder'
  | 'workspaceReady'
  | 'animationResetKey'
  | 'revealSessionId'
  | 'onSessionRevealed'
  | 'rowState'
  | 'onLeaveArchivedOnly'
  | 'home'
  | 't'
> & {
  list: SessionListState
  /** Complete flat account, including hidden rows, for drag writes. */
  sessionIds: readonly SessionId[]
  /** The selected section's subset of that account. */
  rowIds: readonly SessionId[]
  flatKey: string
  pinnedSection?: boolean
  hideWhenEmpty: boolean
}) {
  const revealSession = useCallback((node: SessionNode): void => { onSessionRevealed(node.id) }, [onSessionRevealed])
  const panelActive = usePanelInfo(info => info.activePanelId !== null)
  const statuses = useSessionStatus(s => s)
  const rows = useMemo(
    () => deriveFlat(list, rowIds, rowState, statuses),
    [list, rowIds, rowState, statuses],
  )
  const [drag, setDrag] = useState<DragState | null>(null)
  if (drag !== null && !rows.some(row => row.id === drag.sessionId)) setDrag(null)
  const dropCommitted = useRef(false)
  useNativeDragAcceptance(drag !== null)
  const currentId = panelActive
    ? undefined
    : currentRowSessionId(list)
  const commitDrag = (activeDrag: DragState, over: NonNullable<DragState['over']>): void => {
    if (dropCommitted.current) return
    dropCommitted.current = true
    setDrag(null)
    const nextOrder = sessionDragOrder(sessionIds, rows, activeDrag, over)
    if (nextOrder !== undefined) setSessionOrder(flatKey, nextOrder)
  }
  if (rows.length === 0 && hideWhenEmpty) return null
  const now = Date.now()
  const ordinaryLabel = flatKey === TASK_FLAT_ORDER_KEY ? 'section.tasks' : 'section.sessions'
  const label = t(pinnedSection ? 'section.pinned' : ordinaryLabel)
  return (
    <div className={clsx(css.treeBody, css.wide)}>
      <AnimatedRows
        className={clsx(pinnedSection ? css.pinnedList : css.list, !pinnedSection && css.flatList)}
        role="tree"
        label={label}
        rowKeys={rows.length === 0 ? ['empty'] : rows.map(row => `session:${row.id}`)}
        ready={list.phase === 'ready' && workspaceReady && drag === null}
        resetKey={animationResetKey}
      >
        {rows.length === 0 && (
          <EmptySessions rowState={rowState} onLeaveArchivedOnly={onLeaveArchivedOnly} t={t} />
        )}
        {rows.map((node) => {
          const active = drag !== null
          const normalizeHalf = (half: 'before' | 'after'): 'before' | 'after' =>
            node.blank ? 'after' : half
          return (
            <SessionNodeItem
              key={node.id}
              node={node}
              currentId={currentId}
              now={now}
              onOpen={open}
              preload={preload}
              onRenameRequest={onSessionRenameRequest}
              renderSlot={renderSlot}
              renderFactorySlot={renderFactorySlot} useContextMenu={useContextMenu}
              useContextMenuOpener={useContextMenuOpener}
              onReveal={node.id === revealSessionId ? revealSession : undefined}
              useSessionAccess={useSessionAccess}
              drag={{
                start: () => {
                  dropCommitted.current = false
                  setDrag({ accountKey: flatKey, sessionId: node.id, over: null })
                },
                active,
                marker: active && drag.over?.id === node.id ? drag.over.half : null,
                hover: (half) => {
                  setDrag(current => current === null ? current : {
                    ...current, over: { id: node.id, half: normalizeHalf(half) },
                  })
                },
                drop: (half) => {
                  if (drag !== null) commitDrag(drag, { id: node.id, half: normalizeHalf(half) })
                },
                end: (claimed) => {
                  if (!claimed && drag?.over !== null && drag?.over !== undefined) commitDrag(drag, drag.over)
                  else setDrag(null)
                  dropCommitted.current = false
                },
              }}
              home={home}
              t={t}
            />
          )
        })}
      </AnimatedRows>
    </div>
  )
}

interface BrowseSectionsProps {
  listRef: RefObject<HTMLDivElement | null>
  pinnedIds: ReadonlySet<SessionId>
  children: ReactNode
}

/** Preserve focus when a pin transfer remounts the focused row under a different tree. */
class BrowseSections extends Component<BrowseSectionsProps, object, HTMLElement | null> {
  private readonly sectionsRef = createRef<HTMLDivElement>()

  override getSnapshotBeforeUpdate(previous: BrowseSectionsProps): HTMLElement | null {
    if (previous.pinnedIds === this.props.pinnedIds) return null
    const row = document.activeElement?.closest<HTMLElement>('[data-row-key^="session:"]')
    const key = row?.dataset.rowKey
    if (row === undefined || row === null || key === undefined || !this.sectionsRef.current?.contains(row)) return null
    const id = key.slice('session:'.length) as SessionId
    return previous.pinnedIds.has(id) === this.props.pinnedIds.has(id) ? null : row
  }

  override componentDidUpdate(_previous: BrowseSectionsProps, _state: object, oldRow: HTMLElement | null): void {
    if (oldRow === null || oldRow.isConnected || document.activeElement !== document.body) return
    const list = this.props.listRef.current
    if (list === null) return
    const nextRow = Array.from(this.sectionsRef.current?.querySelectorAll<HTMLElement>('[data-row-key^="session:"]') ?? [])
      .find(row => row.dataset.rowKey === oldRow.dataset.rowKey)
    // The original Workspace may be folded or the returned row below its watermark.
    if (nextRow === undefined || nextRow.closest('[inert]')) {
      list.focus({ preventScroll: true })
      list.scrollIntoView({ block: 'nearest' })
    } else nextRow.focus()
  }

  override render() {
    return (
      <div ref={this.sectionsRef} className={css.browseSections}>
        {this.props.children}
      </div>
    )
  }
}

interface RemoteSearchState {
  query: string
  /** `loading` may already carry the hits streamed so far. */
  status: 'idle' | 'loading' | 'ready' | 'unavailable' | 'error'
  items: readonly SessionSearchItem[]
  hasMore: boolean
  progress?: Extract<SessionSearchFrame, { type: 'done' }>['progress']
  /** Whether the Host search covered all searchable history. */
  complete: boolean
}

/** Which archived Sessions the Host search returns under each sidebar archived filter. */
const ARCHIVED_SEARCH: Record<ArchivedFilter, SessionSearchArchived> = { default: 'exclude', show: 'include', only: 'only' }

/** Flat search body: local metadata matches plus the current Host result page. */
function SearchResults({
  useSessions,
  useSessionStatus,
  open,
  onUnarchive,
  workspaces,
  archivedSessionIds,
  archivedFilter,
  query,
  remote,
  resultLimit,
  showMore: revealPage,
  usePanelInfo,
  useSessionAccess,
  renderSlot,
  home,
  t,
}: Pick<WorkspaceBrowserProps, 'useSessions' | 'useSessionStatus' | 'open' | 't' | 'usePanelInfo' | 'useSessionAccess' | 'renderSlot'> & {
  /** Host account home for POSIX hover-path abbreviation. */
  home?: string | undefined
  workspaces: readonly WorkspaceView[]
  archivedSessionIds: readonly SessionNode['id'][]
  /** Search matches follow the archived filter selected for the list. */
  archivedFilter: SearchArchiveFilter
  /** Unarchive an archived result row in place. */
  onUnarchive: (id: SessionNode['id']) => void
  query: string
  remote: RemoteSearchState
  resultLimit: number
  /** Reveal the next page; activating More or scrolling the list area to its bottom calls this. */
  showMore: (visibleContentCount: number) => void
}) {
  const panelActive = usePanelInfo(info => info.activePanelId !== null)
  const list = useSessions(s => s)
  const statuses = useSessionStatus(s => s)
  const currentRemote: RemoteSearchState = remote.query === query
    ? remote
    : { query, status: 'loading' as const, items: [], hasMore: false, complete: true }
  // The Session list republishes while replies run; each republish updates the
  // previous index so unchanged titles, labels, and ids keep their preparation.
  const [built, setBuilt] = useState(() => ({
    list, workspaces, archivedSessionIds, archivedFilter,
    index: sessionSearchIndex(list, workspaces, archivedSessionIds, archivedFilter),
  }))
  let index = built.index
  if (built.list !== list || built.workspaces !== workspaces
    || built.archivedSessionIds !== archivedSessionIds || built.archivedFilter !== archivedFilter) {
    index = sessionSearchIndex(list, workspaces, archivedSessionIds, archivedFilter, built.index)
    setBuilt({ list, workspaces, archivedSessionIds, archivedFilter, index })
  }
  const local = useMemo(() => matchSessionMetadata(index, query), [index, query])
  const results = useMemo(
    () => deriveSearchResults(local, statuses, currentRemote, resultLimit),
    [local, statuses, currentRemote, resultLimit],
  )
  const now = Date.now()
  const loading = currentRemote.status === 'loading'
  const indexing = !currentRemote.complete && (currentRemote.progress?.state ?? 'indexing') === 'indexing'
  const skeleton = (loading || indexing || results.hasMore) && (
    <span className={css.skeletonRow} aria-hidden="true">
      <span className={css.skeletonDot} />
      <span className={css.skeletonBars}>
        <span className={css.skeletonBar} />
        <span className={clsx(css.skeletonBar, css.skeletonBarWide)} />
      </span>
    </span>
  )
  const currentId = panelActive
    ? undefined
    : currentRowSessionId(list)
  const more = useRef<HTMLButtonElement>(null)
  const moreShown = !loading && results.hasMore
  const showMore = useCallback(() => { revealPage(results.visibleContentCount) }, [revealPage, results.visibleContentCount])
  // Scrolling the list area to its bottom reveals the next page. Only a scroll counts, so More that shows on a short
  // first page waits for an activation. Focusing More scrolls it just into view, which can reach the bottom, so no
  // scroll loads a page while More has focus; its activation does.
  useEffect(() => {
    if (!moreShown) return
    const area = more.current?.closest('[data-sidebar-list-area]')
    /* v8 ignore next -- React attaches More before this effect runs, and search results render inside the list area. */
    if (area == null) return
    const reachBottom = (): void => {
      if (area.ownerDocument.activeElement === more.current) return
      if (area.scrollTop > 0 && Math.ceil(area.scrollTop + area.clientHeight) >= area.scrollHeight) showMore()
    }
    area.addEventListener('scroll', reachBottom, { passive: true })
    return () => { area.removeEventListener('scroll', reachBottom) }
  }, [moreShown, showMore])

  return (
    <div className={clsx(css.treeBody, css.wide)}>
      <div className={css.list}>
        <div className={css.searchTree} role="tree" aria-label={t('search.results.aria')}>
          {results.items.map(result => (
            <SearchResultItem
              key={result.id}
              result={result}
              query={query}
              currentId={currentId}
              onOpen={open}
              onUnarchive={onUnarchive}
              useSessionAccess={useSessionAccess}
              now={now}
              renderSlot={renderSlot}
              home={home}
              t={t}
            />
          ))}
        </div>
        {moreShown ? (
          <button ref={more} type="button" className={css.searchMore} aria-label={t('search.more')} onClick={showMore}>
            <span className={css.skeletonPulse}>{skeleton}</span>
          </button>
        ) : skeleton && (
          <div role="status" className={clsx(css.searchTail, css.skeletonPulse)} aria-label={t('search.pending')}>
            {skeleton}
            {results.items.length === 0 && skeleton}
          </div>
        )}
        {!skeleton && results.items.length === 0 && currentRemote.status === 'unavailable' && (
          <div className={css.empty}>{t('search.metadataOnly')}</div>
        )}
        {!skeleton && results.items.length === 0 && (currentRemote.status === 'ready' || currentRemote.status === 'error') && (
          <div className={css.empty}>{t('search.noMatches')}</div>
        )}
      </div>
    </div>
  )
}

/**
 * Render the browsing region.
 * @param props - composed slot props (shell owner share + store + injected actions).
 * @returns the region element tree.
 */
export function WorkspaceBrowser({
  wide,
  collapsed,
  usePanelInfo,
  expandSidebar,
  useSectionScroller,
  useSessions,
  useSessionStatus,
  useSessionAccess,
  useWorkspaceAccess,
  useWorkspaces,
  useStore,
  actions,
  startSession,
  open,
  preload,
  requestSessionRename,
  notifyArchivedNotOpenable,
  useWorkspaceActionRequest, settleWorkspaceAction,
  deleteWorkspace,
  useTaskDayRequest, settleTaskDay, archiveTaskDay,
  insertWorkspaceBefore,
  unarchiveSession,
  createWorkspace,
  searchSessions,
  searchResultLimit,
  useDirectoryFlow,
  useHeaderActionCount,
  useHostInfo,
  useSearchRetryMs,
  useSearchRetryMaxMs,
  useShortcuts,
  useWorkspaceShortcuts,
  requestSearch,
  requestAddWorkspace,
  closeAddWorkspace,
  setDirectoryBusy,
  renderSlot, renderFactorySlot, useContextMenuOpener, useContextMenu,
  t,
}: WorkspaceBrowserProps) {
  const home = useHostInfo(info => info.home)
  const searchRetryMs = useSearchRetryMs(ms => ms)
  const searchRetryMaxMs = useSearchRetryMaxMs(ms => ms)
  const shortcuts = useShortcuts(rows => rows)
  const searchShortcut = shortcuts.find(row => row.id === 'session.search')
  const addShortcut = shortcuts.find(row => row.id === 'workspace.add')
  const shortcutState = useWorkspaceShortcuts(state => state)
  // Ordering remains live while the rail or search replaces the list body.
  const list = useSessions(state => state)
  const storedWorkspaces = useWorkspaces(state => state.items)
  // The resolved name, not `t`, is the memo dependency: the bound seat keeps
  // its identity across a language switch.
  const defaultWorkspaceName = t('workspace.defaultName')
  const workspaces = useMemo(
    () => storedWorkspaces.map(workspace => ({
      ...workspace,
      title: workspaceDisplayTitle(workspace.title, defaultWorkspaceName),
    })),
    [storedWorkspaces, defaultWorkspaceName],
  )
  const workspacePhase = useWorkspaces(state => state.phase)
  const workspaceStreamState = useWorkspaces(state => state.state)
  const archivedSessionIds = useWorkspaces(state => state.archivedSessionIds)
  const pinnedSessionIds = useWorkspaces(state => state.pinnedSessionIds)
  const directoryFlowAvailable = useDirectoryFlow(occupied => occupied)
  const headerActionCount = useHeaderActionCount(count => count)
  const headerActions = wide ? headerActionCount : 0
  const groupExpansion = useStore(s => s.groupExpansion)
  // Archived sessions are not openable: the row stays visible under the
  // filter but a click explains instead of navigating.
  const guardedOpen = useCallback((sessionId: SessionId): void => {
    if (archivedSessionIds.includes(sessionId)) {
      notifyArchivedNotOpenable()
      return
    }
    open(sessionId)
  }, [archivedSessionIds, notifyArchivedNotOpenable, open])
  const workspaceReady = workspacePhase === 'ready' && workspaceStreamState !== 'loading'
  const currentRowId = currentRowSessionId(list)
  const currentBlank = currentRowId !== undefined && list.byId[currentRowId]?.blank === true ? currentRowId : undefined
  const source = useMemo(() => pinOrderSource(workspaces, list, { pinnedSessionIds, archivedSessionIds }),
    [workspaces, list, pinnedSessionIds, archivedSessionIds])
  const archivedEmptyTasks = useStore(s => s.archivedEmptyTasks)
  const archivedEmptyIds = useMemo(() => new Set(archivedEmptyTasks), [archivedEmptyTasks])
  const inputs = { list, workspaces, source, useStore, actions, currentBlank, archivedEmptyIds }
  const projects = useSectionView('projects', inputs)
  const tasks = useSectionView('tasks', inputs)
  const views = { projects, tasks }
  const searchFilter = useCallback((id: SessionId) => source.taskIds.has(id) ? tasks.archivedFilter : projects.archivedFilter,
    [source.taskIds, tasks.archivedFilter, projects.archivedFilter])
  const pinnedIds = useMemo(() => new Set([...projects.pinned, ...tasks.pinned]), [projects.pinned, tasks.pinned])
  const pinnedRowIds = useMemo(() => projects.flat.filter(id => pinnedIds.has(id)), [projects.flat, pinnedIds])
  const pinnedState = useMemo<SessionRowState>(() => ({ ...source.rowState, archivedFilter: 'default' }), [source.rowState])
  // Settle transfers between sections immediately rather than leaving an exit copy in the old one.
  const animationResetKey = JSON.stringify([projects.groupBy, projects.orderBy, projects.archivedFilter,
    tasks.groupBy, tasks.orderBy, tasks.archivedFilter, [...pinnedIds].sort()])
  // The query outlives the tree and the input (both wide-only) so collapsing
  // does not silently drop an in-progress filter.
  const [query, setQuery] = useState('')
  const [searchExpanded, setSearchExpanded] = useState(false)
  const [searchSpacingMotionEnabled, setSearchSpacingMotionEnabled] = useState(false)
  const [lastSearchRequest, setLastSearchRequest] = useState(0)
  // Search state must commit before the effect expands the shell's external store.
  if (lastSearchRequest !== shortcutState.searchRequest) {
    setLastSearchRequest(shortcutState.searchRequest)
    if (shortcutState.searchRequest !== 0) {
      setSearchExpanded(true)
      setSearchSpacingMotionEnabled(wide)
    }
  }
  // Search gestures animate spacing; entering wide layout from the rail lands at its final geometry.
  if (!wide && searchSpacingMotionEnabled) setSearchSpacingMotionEnabled(false)
  const changeSearchExpanded = useCallback((expanded: boolean): void => {
    setSearchSpacingMotionEnabled(wide)
    setSearchExpanded(expanded)
  }, [wide])
  const [revealSessionId, setRevealSessionId] = useState<SessionId | undefined>(undefined)
  const normalizedQuery = sanitizeSearchQuery(query).trim()
  const hasPinnedRows = normalizedQuery === '' && pinnedRowIds.length > 0
  const revealPinned = revealSessionId !== undefined && pinnedIds.has(revealSessionId)
  const [remoteSearch, setRemoteSearch] = useState<RemoteSearchState>({
    query: '',
    status: 'idle',
    items: [],
    hasMore: false,
    complete: true,
  })
  const searchRoot = useRef<HTMLDivElement | null>(null)
  const searchInput = useRef<HTMLInputElement | null>(null)
  // The list area is this section's own vertical scroller; the sidebar hands wheel
  // scrolling over its viewport to it once the navigation has moved away.
  const { bindScrollerRef } = useSectionScroller()
  const listRef = useRef<HTMLDivElement>(null)
  const bindList = useCallback((node: HTMLDivElement | null) => {
    listRef.current = node
    if (wide) return bindScrollerRef(node)
  }, [bindScrollerRef, wide])
  const focusSearch = useCallback((reveal = false) => {
    const input = searchInput.current
    input?.focus({ preventScroll: true })
    // An overlay that takes focus from the input owns its own reveal.
    if (reveal && input !== null && document.activeElement === input) input.scrollIntoView({ block: 'nearest' })
  }, [])
  // Section-header ＋ opens the picker menu (same popover in wide and rail
  // states; the menu anchors on this button).
  const wsPickerOpen = shortcutState.addRequested
  const wsPlusRef = useRef<HTMLButtonElement>(null)
  const pickFlow = useRef<WorkspacePickFlowHandle>(null)
  // The flow below adopts a header action's directory as it adopts one of its own picks. An action that answers
  // after this region is gone finds no flow and adds nothing.
  const addWorkspace = useCallback(async (path: string): Promise<boolean> => await pickFlow.current?.adopt(path) ?? false, [])
  const workspaceActionRequest = useWorkspaceActionRequest(value => value)

  const openSearchResult = useCallback((sessionId: SessionId): void => {
    if (archivedSessionIds.includes(sessionId)) {
      notifyArchivedNotOpenable()
      return
    }
    setRevealSessionId(sessionId)
    setQuery('')
    changeSearchExpanded(false)
    open(sessionId)
  }, [archivedSessionIds, changeSearchExpanded, notifyArchivedNotOpenable, open])
  useEffect(() => {
    if (normalizedQuery !== '') setRevealSessionId(undefined)
  }, [normalizedQuery])

  // Search takes focus once per opening or shortcut request, including after a hidden sidebar opens for it.
  // Reopening a drawer whose search stayed expanded leaves focus where the drawer puts it.
  const searchFocusPending = useRef(false)
  useEffect(() => {
    searchFocusPending.current = searchExpanded
  }, [searchExpanded])
  useEffect(() => {
    if (shortcutState.searchRequest === 0) return
    closeAddWorkspace()
    if (!wide || collapsed || searchInput.current?.closest('[inert]')) {
      searchFocusPending.current = true
      expandSidebar()
    } else {
      searchFocusPending.current = false
      focusSearch(hasPinnedRows)
    }
  }, [shortcutState.searchRequest, focusSearch])

  useEffect(() => {
    if (!wide || collapsed || !searchExpanded || !searchFocusPending.current) return
    searchFocusPending.current = false
    focusSearch(hasPinnedRows)
  }, [wide, collapsed, searchExpanded, focusSearch, hasPinnedRows])

  // A rail click can mount this listener during its bubble phase. Capture starts
  // with the next click, so only a subsequent outside gesture dismisses search.
  useEffect(() => {
    if (!wide || !searchExpanded) return
    const onClick = (event: MouseEvent): void => {
      // Opening the field can remove the clicked label before this document listener runs.
      if (searchRoot.current && event.composedPath().includes(searchRoot.current)) return
      searchInput.current?.blur()
      if (normalizedQuery !== '') return
      changeSearchExpanded(false)
    }
    document.addEventListener('click', onClick, true)
    return () => { document.removeEventListener('click', onClick, true) }
  }, [normalizedQuery, wide, searchExpanded, changeSearchExpanded])

  // One stream spans both sections. Only a shared filter can exclude hits before ranking.
  const archivedSearch = projects.archivedFilter === tasks.archivedFilter ? ARCHIVED_SEARCH[projects.archivedFilter] : 'include'
  // The Host filters archived Sessions when the search starts, so a changed archive set searches again unless
  // archived Sessions are included either way.
  const searchedArchive = archivedSearch === 'include' ? undefined : archivedSessionIds
  const scope = useMemo(() => ({ normalizedQuery, archivedSearch, searchedArchive, collapsed }),
    [normalizedQuery, archivedSearch, searchedArchive, collapsed])
  const [page, setPage] = useState<{
    scope: typeof scope
    limit: number
    before?: readonly SessionSearchItem[] | undefined
  }>({ scope, limit: searchResultLimit })
  if (page.scope !== scope) setPage({ scope, limit: searchResultLimit })
  const { before } = page
  const showMore = useCallback((visibleContentCount: number) => {
    // Filtered hits count toward `seen`, but cannot fill the next visible page.
    const fetch = remoteSearch.hasMore && visibleContentCount <= page.limit
    setPage({ scope, limit: page.limit + searchResultLimit, before: fetch ? remoteSearch.items : before })
  }, [scope, page.limit, searchResultLimit, before, remoteSearch])
  useEffect(() => {
    if (collapsed || normalizedQuery === '') {
      setRemoteSearch({ query: '', status: 'idle', items: [], hasMore: false, complete: true })
      return
    }
    const controller = new AbortController()
    const base = { query: normalizedQuery }
    const expanded = before !== undefined
    setRemoteSearch(previous => expanded
      ? { ...previous, status: 'loading' }
      : { ...base, status: 'loading', items: [], hasMore: false, complete: true })
    // Keep earlier pages in place. Refresh only the active window while indexing catches up.
    const seen = before?.map(item => item.sessionId)
    let windowItems: readonly SessionSearchItem[] = []
    const run = async (refresh: boolean): Promise<boolean> => {
      const fresh = new Map<SessionId, SessionSearchItem>()
      const frames = searchSessions({
        ...base, archived: archivedSearch,
        ...seen ? { expanded: true, seen } : {},
        ...refresh || expanded ? { continuation: true } : {},
      }, controller.signal)
      for await (const frame of frames) {
        if (controller.signal.aborted) return true
        if (frame.type === 'matches') {
          for (const item of frame.items) fresh.set(item.sessionId, item)
          if (!refresh && !expanded) {
            setRemoteSearch({ ...base, status: 'loading', items: [...fresh.values()], hasMore: false, complete: true })
          }
        } else {
          const retained: SessionSearchItem[] = []
          for (const item of windowItems) {
            const updated = fresh.get(item.sessionId)
            if (updated) {
              retained.push(updated)
              fresh.delete(item.sessionId)
            }
          }
          windowItems = [...retained, ...fresh.values()]
          setRemoteSearch({
            ...base, status: frame.available ? 'ready' : 'unavailable', items: [...(before ?? []), ...windowItems],
            complete: frame.complete, progress: frame.progress, hasMore: frame.hasMore && windowItems.length > 0,
          })
          return frame.complete || (frame.progress !== undefined && frame.progress.state !== 'indexing')
        }
      }
      return true
    }
    let timer = 0
    // An incomplete search repeats only once the synced pauses arrive, which reruns this effect.
    const retry = searchRetryMs === undefined || searchRetryMaxMs === undefined
      ? undefined
      : { delay: Math.min(searchRetryMs, searchRetryMaxMs), max: searchRetryMaxMs }
    const schedule = (refresh: boolean, delay: number): void => {
      timer = window.setTimeout(() => {
        run(refresh).then((complete) => {
          if (complete || controller.signal.aborted || retry === undefined) return
          schedule(true, retry.delay)
          retry.delay = Math.min(retry.delay * 2, retry.max)
        }, () => {
          if (controller.signal.aborted) return
          setRemoteSearch(previous => ({
            ...previous, status: 'error', complete: true, hasMore: false,
          }))
        })
      }, delay)
    }
    schedule(false, expanded ? 0 : SEARCH_DEBOUNCE_MS)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [collapsed, normalizedQuery, archivedSearch, searchedArchive, before, searchSessions,
    searchRetryMs, searchRetryMaxMs])
  // The search results' restore button; the row actions own the rest of the
  // Session verbs as slot entries.
  const onSessionUnarchive = useCallback((sessionId: SessionNode['id']) => {
    unarchiveSession(sessionId).catch((reason: unknown) => {
      console.warn('session unarchive rejected:', reason)
    })
  }, [unarchiveSession])
  const renderDirectoryFlow = useCallback(
    (owner: DirectoryFlowOwnerProps) => renderSlot('sidebar.workspaces.directoryFlow', owner),
    [renderSlot],
  )
  const pickWorkspace = useCallback((workspaceId: WorkspaceId): void => {
    closeAddWorkspace()
    startSession(workspaceId, { clearPreviousDraft: false })
  }, [closeAddWorkspace, startSession])
  const closePicker = useCallback((): void => { closeAddWorkspace() }, [closeAddWorkspace])
  const today = useCalendarDay()
  const taskDayRequest = useTaskDayRequest(value => value)
  const { getTriggerProps } = useContextMenu()
  const order = useStore(s => s.sectionOrder ?? SIDEBAR_SECTIONS)
  const expansion = useStore(s => s.sectionExpansion)
  const drag = useSectionDrag(actions.moveSection)
  const browsing = wide && normalizedQuery === ''
  const statuses = useSessionStatus(s => s)
  const orderedWorkspaces = useMemo(() => [...projects.orderedWorkspaces, ...tasks.orderedWorkspaces],
    [projects.orderedWorkspaces, tasks.orderedWorkspaces])
  const { buckets, treeKey, parents } = useMemo(
    () => workspaceTrees(workspaces, orderedWorkspaces, {
      projects: projects.groupBy === 'workspace-tree', tasks: tasks.groupBy === 'workspace-tree',
    }, today), [workspaces, orderedWorkspaces, projects.groupBy, tasks.groupBy, today],
  )
  const { byTree, days } = useMemo(() => {
    const ancestors = new Set(parents.values())
    const expandedGroups = orderedWorkspaces.filter(({ workspaceId }) => groupExpansion[workspaceId] ?? ancestors.has(workspaceId))
      .map(workspace => workspace.workspaceId as string)
    expandedGroups.push(UNGROUPED_KEY)
    const groups = [projects, tasks].flatMap((view) => {
      if (!browsing || view.groupBy === 'flat') return []
      return deriveGroups(view.catalog, view.orderedWorkspaces, view.rowState, statuses, {
        expandedGroups, ungroupedOrder: view.ungrouped,
      })
    })
    return sectionGroups(groups, treeKey)
  }, [browsing, orderedWorkspaces, projects, tasks, statuses, groupExpansion, treeKey, parents])
  const revealGroup = browsing && !revealPinned && revealSessionId !== undefined && workspaceReady
    ? owningGroupKey(workspaces, revealSessionId) : undefined
  const revealTree = revealGroup === undefined ? undefined : treeKey(revealGroup)
  const treeSection = revealTree === undefined || revealTree === 'projects' || revealTree === 'recent' ? revealTree : 'tasks'
  const revealSection = revealPinned ? 'pinned' : treeSection
  const acknowledgeSessionReveal = useCallback((sessionId: SessionId): void => {
    if (revealSection && revealSection !== 'recent') {
      actions.setSectionExpanded(revealSection, true)
      if (revealSection === 'tasks' && tasks.groupBy !== 'flat' && revealTree) actions.setSectionExpanded(revealTree, true)
    }
    setRevealSessionId(current => current === sessionId ? undefined : current)
  }, [actions, revealSection, revealTree, tasks.groupBy])
  const renderFlatSection = (view: typeof projects, pinnedSection = false) => (
    <FlatList
      useSessionAccess={useSessionAccess}
      usePanelInfo={usePanelInfo}
      list={list}
      sessionIds={view.flat}
      flatKey={view.flatKey}
      rowIds={pinnedSection ? pinnedRowIds : view.ordinary}
      pinnedSection={pinnedSection}
      hideWhenEmpty={view.archivedFilter !== 'only' && (hasPinnedRows || view === tasks)}
      rowState={pinnedSection ? pinnedState : view.rowState}
      onLeaveArchivedOnly={view.leaveArchivedOnly}
      workspaceReady={workspaceReady}
      animationResetKey={animationResetKey}
      useSessionStatus={useSessionStatus}
      open={guardedOpen}
      preload={preload}
      onSessionRenameRequest={requestSessionRename}
      renderSlot={renderSlot}
      renderFactorySlot={renderFactorySlot} useContextMenu={useContextMenu}
      useContextMenuOpener={useContextMenuOpener}
      setSessionOrder={view.saveSessionOrder}
      revealSessionId={pinnedSection === revealPinned ? revealSessionId : undefined}
      onSessionRevealed={acknowledgeSessionReveal}
      home={home}
      t={t}
    />
  )
  const renderTree = (section: WorkspaceSection | 'recent', key: string = section) => {
    const view = section === 'tasks' ? tasks : projects
    const groups = byTree.get(key)
    if (!groups && view.archivedFilter !== 'only' && (byTree.size > 0 || hasPinnedRows)) return null
    return (
      <SessionTree
        useSessionAccess={useSessionAccess}
        useWorkspaceAccess={useWorkspaceAccess}
        usePanelInfo={usePanelInfo}
        list={list}
        shortcuts={shortcuts}
        onSessionRenameRequest={requestSessionRename}
        renderSlot={renderSlot}
        renderFactorySlot={renderFactorySlot} useContextMenu={useContextMenu}
        useContextMenuOpener={useContextMenuOpener}
        workspaces={buckets.get(key) ?? []}
        groups={groups ?? []}
        parents={parents}
        section={section}
        treeLabel={section === 'tasks' ? taskDayLabel(key, today, t) : t('section.sessions')}
        revealGroup={revealTree === key ? revealGroup : undefined}
        ungroupedSessionIds={view.ungrouped}
        workspaceReady={workspaceReady}
        animationResetKey={animationResetKey}
        groupExpansion={groupExpansion}
        setGroupExpanded={actions.setGroupExpanded}
        setSessionOrder={view.saveSessionOrder}
        rowState={view.rowState}
        onLeaveArchivedOnly={view.leaveArchivedOnly}
        startSession={startSession}
        open={guardedOpen}
        preload={preload}
        insertWorkspaceBefore={insertWorkspaceBefore}
        revealSessionId={revealPinned ? undefined : revealSessionId}
        onSessionRevealed={acknowledgeSessionReveal}
        home={home}
        t={t}
      />
    )
  }
  const sectionActions = (section: WorkspaceSection) => (
    <div className={css.headerActions}>
      {wide && (
        <ViewOptionsMenu
          section={section}
          renderSlot={renderSlot}
          groupBy={views[section].groupBy}
          orderBy={views[section].orderBy}
          archivedFilter={views[section].archivedFilter}
          onGroupPick={views[section].pickGroup}
          onOrderPick={views[section].pickOrder}
          onArchivedFilterPick={views[section].pickFilter}
          t={t}
        />
      )}
      {/* Adding is the button's one action, so a composition with no
          picking affordance has nothing to offer here: the region hides the
          button rather than leaving a dead one in the header. */}
      {directoryFlowAvailable && (
        <Tooltip label={t(section === 'tasks' ? 'workspace.addTask' : 'workspace.add')}
          shortcutKeys={section === 'projects' ? addShortcut?.keys : undefined} side="bottom" delayMs={500} portal>
          <button
            ref={section === 'projects' ? wsPlusRef : undefined}
            type="button"
            className={css.iconButton}
            aria-label={t(section === 'tasks' ? 'workspace.addTask' : 'workspace.add')}
            aria-keyshortcuts={section === 'projects' ? addShortcut?.aria : undefined}
            onClick={() => {
              requestAddWorkspace(section)
            }}
          >
            <IconProjectAddOutlineRegular size={wide ? 16 : 18} />
          </button>
        </Tooltip>
      )}
      {section === 'projects' && headerActions > 0 && (
        <div className={css.headerActionList} style={{ '--workspace-header-action-count': headerActions } as CSSProperties}>
          {renderSlot('sidebar.workspaces.header.action', { busy: shortcutState.directoryBusy, addWorkspace })}
        </div>
      )}
      {section === 'projects' && <WorkspacePickFlow
        t={t}
        open={wsPickerOpen}
        section={shortcutState.addSection ?? 'projects'}
        anchorRef={wsPlusRef}
        useWorkspaces={useWorkspaces}
        createWorkspace={createWorkspace}
        useDirectoryFlow={useDirectoryFlow}
        renderDirectoryFlow={renderDirectoryFlow}
        addOnly
        ref={pickFlow}
        onBusyChange={setDirectoryBusy}
        side="right"
        onPick={pickWorkspace}
        onClose={closePicker}
      />}
    </div>
  )
  const renderDay = (day: string) => {
    const expanded = revealTree === day || (expansion?.[day] ?? day === todayKey(today))
    const label = taskDayLabel(day, today, t)
    const target = () => ({
      kind: 'taskDay' as const,
      value: { key: day },
    })
    return (
      <div key={day} data-task-day={day}>
        <button type="button" className={css.dayToggle} aria-expanded={expanded}
          {...getTriggerProps(workspaceReady ? target : undefined)}
          onClick={() => { actions.setSectionExpanded(day, !expanded) }}>
          {label}
          <IconChevronRightOutlineRegular className={css.twist} size={12} aria-hidden="true" />
        </button>
        <div className={css.fold} inert={!expanded} aria-hidden={!expanded}>
          <div className={css.foldBody}>{renderTree('tasks', day)}</div>
        </div>
      </div>
    )
  }
  const labels = {
    pinned: t('section.pinned'), projects: t('section.workspaces'), tasks: t('section.tasks'), recent: t('group.ungrouped'),
  }
  const renderSectionBody = (section: SidebarSection, flat: boolean) => {
    if (section === 'pinned') return renderFlatSection(projects, true)
    if (flat && section !== 'recent') return renderFlatSection(views[section])
    if (section === 'tasks') {
      if (!days.length && tasks.archivedFilter === 'only') {
        return <EmptySessions rowState={tasks.rowState} onLeaveArchivedOnly={tasks.leaveArchivedOnly} t={t} />
      }
      return days.map(renderDay)
    }
    return renderTree(section)
  }
  const renderSection = (section: SidebarSection) => {
    const projects = section === 'projects'
    const recent = section === 'recent'
    if (section === 'pinned' && (!wide || !hasPinnedRows)) return null
    if (section === 'tasks' && !wide) return null
    if (recent && !byTree.has('recent')) return null
    const flat = (projects || section === 'tasks') && views[section].groupBy === 'flat'
    const expanded = flat || section === revealSection
      || (recent ? groupExpansion[UNGROUPED_KEY] ?? false : expansion?.[section] ?? true)
    const toggle = () => {
      if (recent) actions.setGroupExpanded(UNGROUPED_KEY, !expanded)
      else actions.setSectionExpanded(section, !expanded)
    }
    return (
      <div key={section} data-sidebar-section={section} className={css.section}
        role={recent ? 'tree' : undefined} aria-label={recent ? labels.recent : undefined}
        hidden={wide && !browsing}
        data-dragging={drag.dragging === section || undefined}
        data-insert={drag.over?.id === section ? drag.over.side : undefined}>
        <div className={css.sectionHeader} data-sidebar-workspace-header={projects ? '' : undefined}>
          {wide && flat && <span className={css.sectionLabel}>{projects ? t('section.sessions') : labels.tasks}</span>}
          {wide && !flat && (
            <button type="button" className={css.sectionToggle} aria-expanded={expanded}
              role={recent ? 'treeitem' : undefined} data-row-key={recent ? `workspace:${UNGROUPED_KEY}` : undefined}
              onClick={toggle} {...(browsing && drag.bind(section))}>
              <span className={css.sectionLabel}><span>{labels[section]}</span></span>
              <IconChevronRightOutlineRegular className={css.twist} size={12} aria-hidden="true" />
            </button>
          )}
          {(projects || section === 'tasks') && sectionActions(section)}
        </div>
        {browsing && <div className={css.fold} inert={!expanded} aria-hidden={!expanded}>
          <div className={css.foldBody}>{renderSectionBody(section, flat)}</div>
        </div>}
      </div>
    )
  }
  return (
    <BrowseSections listRef={listRef} pinnedIds={pinnedIds}>
      <div className={clsx(css.root, !wide && css.rail)}>
        <div data-sidebar-search-row="" className={clsx(css.sectionHeader, wide && searchSpacingMotionEnabled && css.searchSpacingMotion)}>
          {wide && (
            <div className={clsx(css.searchSlot, searchExpanded && css.searchSlotExpanded)}>
              <div
                ref={searchRoot}
                className={clsx(css.search, searchExpanded && css.searchExpanded)}
                onClick={() => {
                  closeAddWorkspace()
                  changeSearchExpanded(true)
                  focusSearch()
                }}
              >
                <Tooltip label={t('search')} shortcutKeys={searchShortcut?.keys} side="bottom" delayMs={500} disabled={searchExpanded} portal>
                  <button
                    type="button"
                    className={css.searchButton}
                    aria-label={t('search.sessions.aria')}
                    aria-keyshortcuts={searchShortcut?.aria}
                    aria-expanded={searchExpanded}
                    onClick={() => {
                      requestSearch()
                    }}
                  >
                    <IconSearchOutlineRegular size={searchExpanded ? 11 : 14} />
                    {!searchExpanded && <span>{t('search')}</span>}
                  </button>
                </Tooltip>
                <input
                  ref={searchInput}
                  className={css.searchInput}
                  type="text"
                  placeholder={t('search.placeholder')}
                  maxLength={SEARCH_QUERY_MAX_CODE_UNITS}
                  value={query}
                  tabIndex={searchExpanded ? 0 : -1}
                  onChange={(e) => { setQuery(sanitizeSearchQuery(e.target.value)) }}
                  onKeyDown={(e) => {
                    if (e.key !== 'Escape') return
                    setQuery('')
                    changeSearchExpanded(false)
                  }}
                />
                {searchExpanded && (
                  <button
                    type="button"
                    className={css.clearButton}
                    aria-label={t('search.clear')}
                    onClick={(e) => {
                      e.stopPropagation()
                      setQuery('')
                      changeSearchExpanded(false)
                    }}
                  >
                    <IconCloseFillRegular />
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
        <HoverCardGroup className={css.browseSections}>
          <div ref={bindList} className={clsx(css.listArea, collapsed && css.collapsing)}
            data-sidebar-list-area="" data-sidebar-sections="" tabIndex={-1}>
            {order.map(renderSection)}
            {wide && !browsing && (
              <SearchResults
                renderSlot={renderSlot}
                usePanelInfo={usePanelInfo}
                useSessionAccess={useSessionAccess}
                useSessions={useSessions}
                useSessionStatus={useSessionStatus}
                open={openSearchResult}
                onUnarchive={onSessionUnarchive}
                workspaces={workspaces}
                archivedSessionIds={archivedSessionIds}
                archivedFilter={searchFilter}
                query={normalizedQuery}
                remote={remoteSearch}
                resultLimit={page.limit}
                showMore={showMore}
                home={home}
                t={t}
              />
            )}
          </div>
        </HoverCardGroup>
        {/* The collapsed rail keeps search as its own 36px control. */}
        {!wide && <div className={css.search}>
          <Tooltip label={t('search')} shortcutKeys={searchShortcut?.keys} portal>
            <button
              type="button"
              className={css.searchButton}
              aria-label={t('search.sessions.aria')}
              aria-keyshortcuts={searchShortcut?.aria}
              onClick={() => {
                requestSearch()
              }}
            >
              <IconSearchOutlineRegular size={18} />
            </button>
          </Tooltip>
        </div>}
        {taskDayRequest !== null && <TaskDayArchive request={taskDayRequest} archiveTaskDay={archiveTaskDay}
          settleTaskDay={settleTaskDay} t={t} />}
        {workspaceActionRequest !== null && <WorkspaceDialogs key={`${workspaceActionRequest.action}/${workspaceActionRequest.workspaceId}`}
          request={workspaceActionRequest} workspaces={workspaces} deleteWorkspace={deleteWorkspace}
          settleWorkspaceAction={settleWorkspaceAction} t={t} />}
      </div>
    </BrowseSections>
  )
}
