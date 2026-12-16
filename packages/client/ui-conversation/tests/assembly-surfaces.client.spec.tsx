// @vitest-environment jsdom
import { syncedConfig } from '@deepseek-ai/dsh-client-test-runtime'
import { apply as applyMenus, inject as injectMenus } from '@deepseek-ai/dsh-client-ui-context-menu/client'
/** Conversation assembly acceptance independent of Tool presentation. */
import './control-row-dom.ts'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { ISession } from '@deepseek-ai/dsh-api-session-controller/client'
import type { PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import {
  RemoteError, SlotTestRuntime, usePinnedBrowserLanguages, stubConfigForm,
} from '@deepseek-ai/dsh-client-test-runtime'
import { InputHub } from '../src/client/input/hub.ts'
import { apply, inject, type EmptyWorkspaceOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'

// jsdom implements no Range geometry (Lexical's scroll-into-view measures the
// caret with one once the surface is genuinely contenteditable).
Range.prototype.getBoundingClientRect = () => ({
  top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}),
})


usePinnedBrowserLanguages('zh-CN')


const SID = 's1' as SessionId

/** jsdom has no ResizeObserver; the composer seat publishes its height through one. */
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
})

type AppRootProps = PropsRenderSlots<'main'>
function AppRoot({ renderSlot }: AppRootProps) {
  return <>{renderSlot('main', {}, { entryKey: 'conversation' })}</>
}

const LAYOUT_CHILDREN = {
  'main': { kind: 'keyed', scope: 'root' },
} as const

function provideWorkspaceNavigation(runtime: SlotTestRuntime): (id: SessionId) => void {
  let mainReference: ReturnType<typeof runtime.sessions.retain> | undefined
  const openSession = (id: SessionId): void => {
    const next = runtime.sessions.retain(id, { source: 'mainView', facets: { conversation: true } })
    mainReference?.release()
    mainReference = next
  }
  runtime.ctx.provide('uiWorkspace', {
    openWorkspace: vi.fn(async (_workspaceId: WorkspaceId, beforeOpen: (id: SessionId) => void) => {
      beforeOpen(SID)
      openSession(SID)
    }),
    openSession,
  } as never)
  return openSession
}

function WorkspaceProbe({ open }: EmptyWorkspaceOwnerProps) {
  const [count, setCount] = useState(0)
  return (
    <button data-testid="workspace-probe" onClick={() => { setCount(value => value + 1) }}>
      {String(open)}:{count}
    </button>
  )
}

async function bench(opts?: { blank?: boolean }) {
  const runtime = await SlotTestRuntime.create()
  const openSession = provideWorkspaceNavigation(runtime)
  runtime.ctx.provide('configForms', { developerTools: { enabled: createSnapshotStore(true) }, get: () => stubConfigForm().scope } as never)
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.ctx.provide('locale', locale)
  runtime.slots.installLocale(locale)
  runtime.ctx.provide('shortcuts', { catalog: createSnapshotStore([]) })
  await runtime.mount({ inject: [...injectMenus], apply: applyMenus }, syncedConfig({ resolutionTimeoutMs: 1000 }))
  await runtime.sessions.add({
    id: SID,
    summary: { title: 'S', displayTitle: 'S', cwd: '/proj' },
    ...(opts?.blank === true ? { snapshot: { blank: true } } : {}),
    session: {
      loadOlder: vi.fn<ISession['loadOlder']>(),
      prompt: vi.fn<ISession['prompt']>(async () => ({ ok: true, value: { accepted: true } })),
    },
  })
  openSession(SID)
  await runtime.root.declare(LAYOUT_CHILDREN, AppRoot)
  await runtime.mount({ inject: [...inject], apply }, syncedConfig({ busyEnter: 'queue', detachedViewLimit: 5, maxConcurrentFileUploads: 2 }))
  return runtime
}

function SessionRow({ sessionId, useSession }: PropsRuntime<'conversation.view'>) {
  const [expanded, setExpanded] = useState(false)
  const running = useSession(session => session.running)
  return (
    <button aria-expanded={expanded} onClick={() => { setExpanded(!expanded) }}>
      {sessionId}:{running ? 'running' : 'done'}
    </button>
  )
}

describe('main Conversation views', () => {
  it('restores the same row and draft surface with the latest Session state, isolated from the foreground', async () => {
    const runtime = await bench()
    try {
      const other = await runtime.sessions.add({ id: 'other' })
      runtime.slots.register({ name: 'conversation.view', id: 'chat' }, SessionRow)
      await runtime.flush()
      const recent = runtime.sessions.retainFor(runtime.ctx, SID, { source: 'recentViews' })
      const view = runtime.renderRoot()
      const row = view.getByText('s1:done')
      const draft = view.getByRole('textbox')
      fireEvent.click(row)
      draft.focus()
      expect(document.activeElement).toBe(draft)
      act(() => { runtime.ctx.uiWorkspace.openSession(other) })
      const otherRow = view.getByText('other:done')
      expect(otherRow.getAttribute('aria-expanded')).toBe('false')
      expect(row.isConnected).toBe(false)
      expect(draft.isConnected).toBe(false)
      expect(document.querySelectorAll('[data-conversation-scroll]')).toHaveLength(1)
      expect(document.activeElement).toBe(view.getByRole('textbox'))
      await runtime.sessions.appendEvent(SID, {
        type: 'event', event: { type: 'turn/start', seq: SessionSeq(1), time: 1, data: { turn: 1 } },
      })
      expect(runtime.ctx.uiConversation.binding(SID).openTurn.getSnapshot()).toBe(1)
      expect(runtime.ctx.uiConversation.binding(other).openTurn.getSnapshot()).toBeUndefined()
      await runtime.sessions.updateSessionSnapshot(SID, (session) => { session.running = true })
      expect(view.queryByText('s1:running')).toBeNull()
      expect(view.getByText('other:done')).toBe(otherRow)
      act(() => {
        runtime.sessions.retainFor(runtime.ctx, other, { source: 'recentViews' })
        runtime.ctx.uiWorkspace.openSession(SID)
        recent.release()
      })
      expect(view.getByText('s1:running')).toBe(row)
      expect(row.getAttribute('aria-expanded')).toBe('true')
      expect(view.getByRole('textbox')).toBe(draft)
      expect(document.activeElement).toBe(draft)
      expect(otherRow.isConnected).toBe(false)
      act(() => { runtime.ctx.uiWorkspace.openSession(other) })
      expect(view.getByText('other:done')).toBe(otherRow)
      expect(row.isConnected).toBe(false)
    } finally {
      await runtime.dispose()
    }
  })

  it('leaves a removed foreground Session to its main owner without replacing the disabled composer', async () => {
    const runtime = await bench()
    try {
      const view = runtime.renderRoot()
      const draft = view.getByRole('textbox')
      await runtime.sessions.remove(SID)
      expect(runtime.sessions.retainInfo(SID).getSnapshot().retainedBy).toEqual({ mainView: 1 })
      expect(view.getByRole('textbox')).toBe(draft)
      expect(draft.getAttribute('aria-disabled')).toBe('true')
    } finally {
      await runtime.dispose()
    }
  })

  it('releases older views on capacity, loss of recent retention, removal and unmount without owning connections', async () => {
    const runtime = await bench()
    try {
      const second = await runtime.sessions.add({ id: 'second' })
      const third = await runtime.sessions.add({ id: 'third' })
      const more = []
      for (const id of ['fourth', 'fifth', 'sixth', 'seventh']) more.push(await runtime.sessions.add({ id }))
      const info = (id: SessionId) => runtime.sessions.retainInfo(id).getSnapshot()
      const select = (id: SessionId) => { act(() => { runtime.ctx.uiWorkspace.openSession(id) }) }
      runtime.sessions.retainFor(runtime.ctx, SID, { source: 'recentViews' })
      const recentSecond = runtime.sessions.retainFor(runtime.ctx, second, { source: 'recentViews' })
      for (const id of [third, ...more]) runtime.sessions.retainFor(runtime.ctx, id, { source: 'recentViews' })
      const view = runtime.renderRoot()
      const firstDraft = view.getByRole('textbox')
      select(second)
      expect(info(SID)).toMatchObject({
        retainedBy: { recentViews: 1, conversationView: 1 }, retainedFacets: { conversationCache: 1 }, connectionCount: 1,
      })
      select(third)
      for (const id of more.slice(0, 3)) select(id)
      select(SID)
      expect(view.getByRole('textbox')).toBe(firstDraft)
      expect(info(second).retainedBy.conversationView).toBe(1)
      select(more[3]!)
      expect(info(second).retainedBy).toEqual({ recentViews: 1 })
      expect(info(second).retainedFacets).toBeUndefined()
      expect(info(third).connectionCount).toBe(1)
      act(() => { recentSecond.release() })
      expect(info(second).referenceCount).toBe(0)
      select(SID)
      expect(view.getByRole('textbox')).toBe(firstDraft)
      select(third)
      await runtime.sessions.remove(SID)
      expect(info(SID).retainedBy).toEqual({ recentViews: 1 })
      view.unmount()
      expect(info(third).retainedBy).toEqual({ mainView: 1, recentViews: 1 })
    } finally {
      await runtime.dispose()
    }
  })
})

describe('resident composer', () => {
  it('renders the locked view state while no session exists at all', async () => {
    const runtime = await SlotTestRuntime.create()
    provideWorkspaceNavigation(runtime)
    runtime.ctx.provide('configForms', { developerTools: { enabled: createSnapshotStore(true) }, get: () => stubConfigForm().scope } as never)
    const locale = new LocaleRuntime(runtime.ctx)
    runtime.ctx.provide('locale', locale)
    runtime.slots.installLocale(locale)
    runtime.ctx.provide('shortcuts', { catalog: createSnapshotStore([]) })
    await runtime.mount({ inject: [...injectMenus], apply: applyMenus }, syncedConfig({ resolutionTimeoutMs: 1000 }))
    await runtime.root.declare(LAYOUT_CHILDREN, AppRoot)
    await runtime.mount({ inject: [...inject], apply }, syncedConfig({ busyEnter: 'queue', detachedViewLimit: 5, maxConcurrentFileUploads: 2 }))
    runtime.slots.register({ name: 'conversation.hero.workspace' }, WorkspaceProbe)
    const view = runtime.renderRoot()
    const textarea = view.container.querySelector<HTMLDivElement>('[data-composer-input]')
    expect(textarea).not.toBeNull()
    expect(textarea!.getAttribute('aria-disabled')).not.toBe('true')
    expect(textarea!.getAttribute('contenteditable')).not.toBe('true')
    expect(textarea!.getAttribute('aria-haspopup')).toBe('menu')
    expect(view.getByTestId('workspace-probe').textContent).toBe('false:0')
    fireEvent.click(textarea!)
    expect(view.getByTestId('workspace-probe').textContent).toBe('true:0')
    expect(textarea!.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(view.getByRole('button', { name: '选择工作区' }))
    fireEvent.keyDown(textarea!, { key: 'Enter' })
    expect(view.getByTestId('workspace-probe').textContent).toBe('true:0')
    expect(view.getByRole('button', { name: '选择工作区' })).toBeTruthy()
    await runtime.dispose()
  })

  it('keeps the complete Hero tree mounted when the first Workspace session appears', async () => {
    const runtime = await SlotTestRuntime.create()
    const openSession = provideWorkspaceNavigation(runtime)
    runtime.ctx.provide('configForms', { developerTools: { enabled: createSnapshotStore(true) }, get: () => stubConfigForm().scope } as never)
    const locale = new LocaleRuntime(runtime.ctx)
    runtime.ctx.provide('locale', locale)
    runtime.slots.installLocale(locale)
    runtime.ctx.provide('shortcuts', { catalog: createSnapshotStore([]) })
    await runtime.mount({ inject: [...injectMenus], apply: applyMenus }, syncedConfig({ resolutionTimeoutMs: 1000 }))
    await runtime.workspaces.update((draft) => {
      draft.items = [{ workspaceId: 'w1', title: 'Proj', path: '/proj', sessionIds: [SID] }] as never
    })
    await runtime.root.declare(LAYOUT_CHILDREN, AppRoot)
    await runtime.mount({ inject: [...inject], apply }, syncedConfig({ busyEnter: 'queue', detachedViewLimit: 5, maxConcurrentFileUploads: 2 }))
    runtime.slots.register({ name: 'conversation.hero.workspace' }, WorkspaceProbe)
    const view = runtime.renderRoot()

    const root = view.container.querySelector('[data-phase="hero"]')!
    const scrollBody = view.container.querySelector('[data-conversation-scroll]')!
    const composerSeat = view.container.querySelector('[data-composer-seat]')!
    const textarea = view.container.querySelector<HTMLDivElement>('[data-composer-input]')!
    const workspaceChip = view.getByRole('button', { name: '选择工作区' })
    const workspaceProbe = view.getByTestId('workspace-probe')
    expect(textarea.getAttribute('aria-disabled')).not.toBe('true')
    expect(textarea.getAttribute('contenteditable')).not.toBe('true')

    fireEvent.click(workspaceChip)
    fireEvent.click(workspaceProbe)
    expect(workspaceProbe.textContent).toBe('true:1')

    await runtime.sessions.add({
      id: SID,
      summary: { title: 'S', displayTitle: 'S', cwd: '/proj', blank: true },
      snapshot: { blank: true },
    })
    openSession(SID)
    await runtime.flush()

    expect(view.container.querySelector('[data-phase="hero"]')).toBe(root)
    expect(view.container.querySelector('[data-conversation-scroll]')).toBe(scrollBody)
    expect(view.container.querySelector('[data-composer-seat]')).toBe(composerSeat)
    expect(view.container.querySelector<HTMLDivElement>('[data-composer-input]')).toBe(textarea)
    expect(view.getByRole('button', { name: '选择工作区' })).toBe(workspaceChip)
    expect(view.getByTestId('workspace-probe')).toBe(workspaceProbe)
    expect(workspaceProbe.textContent).toBe('true:1')
    expect(textarea.getAttribute('aria-disabled')).not.toBe('true')
    expect(textarea.getAttribute('contenteditable')).toBe('true')
    await runtime.dispose()
  })

  it('the textarea survives the blank→active conversion as the same DOM node', async () => {
    const runtime = await bench({ blank: true })
    await runtime.workspaces.update((draft) => {
      draft.items = [{ workspaceId: 'w1', title: 'Proj', path: '/proj', sessionIds: [SID] }] as never
    })
    const view = runtime.renderRoot()
    const hero = view.container.querySelector<HTMLDivElement>('[data-composer-input]')
    expect(hero).not.toBeNull()
    expect(hero!.getAttribute('aria-disabled')).not.toBe('true')

    await runtime.sessions.updateSessionSnapshot(SID, (draft) => {
      draft.blank = false
    })
    expect(view.container.querySelector<HTMLDivElement>('[data-composer-input]')).toBe(hero)
    await runtime.dispose()
  })
})

describe('prompt rejection through the assembled composer', () => {
  it('renders the promptError alert strip and keeps the draft in the machine', async () => {
    const runtime = await SlotTestRuntime.create()
    const openSession = provideWorkspaceNavigation(runtime)
    runtime.ctx.provide('configForms', { developerTools: { enabled: createSnapshotStore(true) }, get: () => stubConfigForm().scope } as never)
    const locale = new LocaleRuntime(runtime.ctx)
    runtime.ctx.provide('locale', locale)
    runtime.slots.installLocale(locale)
    runtime.ctx.provide('shortcuts', { catalog: createSnapshotStore([]) })
    await runtime.mount({ inject: [...injectMenus], apply: applyMenus }, syncedConfig({ resolutionTimeoutMs: 1000 }))
    const prompt = vi.fn<ISession['prompt']>(async () => ({
      ok: false,
      error: new RemoteError('session/agent-busy', 'prompt rejected before acceptance', { reason: 'busy' }),
    }))
    await runtime.sessions.add({
      id: SID,
      summary: { title: 'S', displayTitle: 'S', cwd: '/proj' },
      session: { prompt, loadOlder: vi.fn<ISession['loadOlder']>() },
    })
    openSession(SID)
    await runtime.root.declare(LAYOUT_CHILDREN, AppRoot)
    await runtime.mount({ inject: [...inject], apply }, syncedConfig({ busyEnter: 'queue', detachedViewLimit: 5, maxConcurrentFileUploads: 2 }))
    const view = runtime.renderRoot()

    const composer = view.container.querySelector<HTMLDivElement>('[data-composer-input]')!
    // Write through the assembled input resolver (contenteditable change
    // events carry no value; the resolver is the public draft write path).
    const conversation = runtime.ctx.get('conversation') as { input: unknown }
    const shell = (conversation.input as InputHub).shell(SID)
    act(() => { shell.setDraft('do not lose this') })
    fireEvent.keyDown(composer, { key: 'Enter' })
    await waitFor(() => { expect(prompt).toHaveBeenCalledOnce() })

    await runtime.sessions.updateSessionSnapshot(SID, (draft) => {
      draft.promptError = {
        op: 'send',
        error: new RemoteError('session/agent-busy', 'prompt rejected before acceptance', { reason: 'busy' }),
      }
    })
    const alert = await view.findByRole('alert')
    expect(alert.textContent).toContain('prompt rejected before acceptance (session/agent-busy)')
    await waitFor(() => {
      expect(shell.snapshot.draft).toBe('do not lose this')
    })
    await runtime.dispose()
  })
})

describe('title projection across assembled surfaces', () => {
  it('one summary update re-labels the current-session crumb', async () => {
    const runtime = await bench()
    const view = runtime.renderRoot()
    const hierarchy = view.getByRole('navigation', { name: '会话层级' })
    expect(within(hierarchy).getByText('S').tagName).toBe('SPAN')

    await runtime.sessions.updateSummary(SID, { displayTitle: '修订标题', title: '修订标题' })
    await waitFor(() => {
      expect(within(hierarchy).getByText('修订标题').tagName).toBe('SPAN')
    })
    expect(within(hierarchy).queryByText('S')).toBeNull()
    await runtime.dispose()
  })
})
