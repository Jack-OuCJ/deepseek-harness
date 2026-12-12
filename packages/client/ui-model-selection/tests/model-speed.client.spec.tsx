// @vitest-environment jsdom

import { fireEvent, screen, within } from '@testing-library/react'
import { expect, it, onTestFinished } from 'vitest'
import { SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { ModelSelection, SessionSelectModelRequest } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SubagentSelectModelRequest } from '@deepseek-ai/dsh-subagent/client'
import { apply, inject } from '../src/client/index.ts'
import { en } from '../src/client/locales.ts'

async function renderSpeedPicker(options: {
  child?: boolean
  beforeSelect?: () => Promise<{ ok: false; error: { code: string; message: string } } | undefined>
} = {}) {
  const runtime = await SlotTestRuntime.create()
  onTestFinished(() => runtime.dispose())
  const locale = new LocaleRuntime(runtime.ctx)
  locale.setLocale('en')
  runtime.ctx.provide('locale', locale)
  runtime.slots.installLocale(locale)
  runtime.ctx.provide('commandUi', { register: () => () => {} } as never)
  const route = { provider: 'openai-codex', model: 'gpt-6.2-sol' }
  const catalog: ModelCatalog = {
    default: route,
    routableProviders: [route.provider],
    groups: [{
      id: route.provider,
      name: 'OpenAI Codex',
      models: [
        { id: route.model, name: 'GPT-6.2 Sol', speeds: ['standard', 'fast', 'ultrafast'] },
        { id: 'fast-only', name: 'Fast-only model', speeds: ['standard', 'fast'] },
        { id: 'no-speed', name: 'No-speed model' },
      ],
    }],
    failures: [],
  }
  let selectionSpeed: ModelSelection['speed'] = options.child === true ? 'fast' : undefined
  const writeSelection = async ({ sessionId, provider, model, speed }: SessionSelectModelRequest) => {
    const rejected = await options.beforeSelect?.()
    if (rejected !== undefined) return rejected
    const selected = { provider, model }
    selectionSpeed = speed ?? selectionSpeed
    const projection = { lastUsed: null, next: selected, ...selectionSpeed === undefined ? {} : { speed: selectionSpeed } }
    await runtime.sessions.setProjection(sessionId, 'modelSelection', projection)
    return { ok: true, value: { selected: { ...selected, ...speed === undefined ? {} : { speed } } } }
  }
  let selectionWrite: ReturnType<typeof writeSelection> | undefined
  const childSelections: SubagentSelectModelRequest[] = []
  const selectModel = (request: SessionSelectModelRequest) => {
    selectionWrite = writeSelection(request)
    return selectionWrite
  }
  runtime.remote.provideNamespaces({
    models: { catalog: () => Promise.resolve({ ok: true, value: catalog }) },
    session: { selectModel },
    subagents: {
      selectModelByUser: (request: SubagentSelectModelRequest) => {
        childSelections.push(request)
        const { childSessionId: sessionId, ...selection } = request
        return selectModel({ sessionId, ...selection })
      },
    },
  })
  await runtime.declare({
    'conversation.input.model': { kind: 'single', scope: 'session' },
    'conversation.input.left': { kind: 'list', scope: 'session' },
    'conversation.input.right': { kind: 'list', scope: 'session' },
  })
  const id = await runtime.sessions.add({ id: 'codex-speed' })
  await runtime.sessions.setProjection(id, 'modelSelection', {
    lastUsed: null, next: route, ...selectionSpeed === undefined ? {} : { speed: selectionSpeed },
  })
  const session = runtime.sessions.retain(options.child === true
    ? { parentSessionId: await runtime.sessions.add({ id: 'parent' }), childSessionId: id, mode: 'continuable' }
    : id)
  await session.ready
  await runtime.mount({ inject, apply })
  const left = runtime.renderSlot('conversation.input.left', {}, { session }).view
  const right = runtime.renderSlot('conversation.input.right', {}, { session }).view
  runtime.renderSlot('conversation.input.model', { locked: false }, { session })
  const trigger = await screen.findByRole('button', { name: /Select model, current GPT-6.2 Sol/ })
  async function clickSelection(row: HTMLElement): Promise<void> {
    fireEvent.click(row)
    await selectionWrite
    await runtime.flush()
  }
  return { left, right, trigger, clickSelection, childSelections }
}

it('opens the Speed pane by keyboard and shows accelerated tiers on the model side of the composer', async () => {
  const { left, right, trigger, clickSelection } = await renderSpeedPicker()
  fireEvent.click(trigger)
  fireEvent.keyDown(trigger, { key: 'ArrowUp' })
  const speedRow = screen.getByRole('menuitem', { name: /Speed.*Standard/ })
  expect(document.activeElement).toBe(speedRow)
  fireEvent.keyDown(speedRow, { key: 'Tab' })
  const pane = screen.getByRole('group', { name: 'Speed' })
  let selected = within(pane).getByRole('button', { pressed: true, name: 'Standard' })
  expect(document.activeElement).toBe(selected)
  expect(right.queryByRole('status')).toBeNull()

  for (const [name, boltCount] of [['Fast', 1], ['Ultrafast', 2], ['Standard', 0]] as const) {
    fireEvent.keyDown(selected, { key: 'ArrowDown' })
    const next = within(pane).getByRole('button', { pressed: false, name })
    expect(document.activeElement).toBe(next)
    await clickSelection(next)
    expect(left.queryByRole('status')).toBeNull()
    if (boltCount === 0) expect(right.queryByRole('status')).toBeNull()
    else expect(right.getByRole('status', { name: `Speed: ${name}` }).querySelectorAll('[aria-hidden]')).toHaveLength(boltCount)
    selected = within(pane).getByRole('button', { pressed: true, name })
  }
  fireEvent.keyDown(selected, { key: 'Escape' })
  const returned = screen.getByRole('menuitem', { name: /Speed.*Standard/ })
  expect(document.activeElement).toBe(returned)
})

it('shows temporary Standard or no speed after a model switch and restores the saved tier on return', async () => {
  const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: () => {} })
  onTestFinished(() => {
    if (originalScrollIntoView === undefined) Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
    else Object.defineProperty(Element.prototype, 'scrollIntoView', originalScrollIntoView)
  })
  const { right, trigger, clickSelection } = await renderSpeedPicker()
  const openSpeed = (current: string): HTMLElement => {
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: `Speed: ${current}` }))
    return screen.getByRole('group', { name: 'Speed' })
  }
  const selectSpeed = async (current: string, next: string): Promise<void> => {
    const pane = openSpeed(current)
    await clickSelection(within(pane).getByRole('button', { name: next }))
    fireEvent.keyDown(within(pane).getByRole('button', { pressed: true, name: next }), { key: 'Escape' })
    fireEvent.keyDown(screen.getByRole('menuitem', { name: `Speed: ${next}` }), { key: 'Escape' })
  }
  const selectModel = async (name: string, open = true): Promise<void> => {
    if (open) fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: /^Model/ }))
    await clickSelection(screen.getByRole('menuitemradio', { name }))
  }
  await selectSpeed('Standard', 'Ultrafast')
  await selectModel('Fast-only model')
  expect(right.queryByRole('status')).toBeNull()
  await selectModel('No-speed model')
  expect(right.queryByRole('status')).toBeNull()
  fireEvent.click(trigger)
  expect(screen.queryByRole('menuitem', { name: /^Speed:/ })).toBeNull()
  await selectModel('GPT-6.2 Sol', false)
  expect(right.getByRole('status', { name: 'Speed: Ultrafast' }).querySelectorAll('[aria-hidden]')).toHaveLength(2)

  await selectModel('Fast-only model')
  await selectSpeed('Standard', 'Fast')
  await selectModel('GPT-6.2 Sol')
  expect(right.getByRole('status', { name: 'Speed: Fast' }).querySelectorAll('[aria-hidden]')).toHaveLength(1)
})

it('keeps focus while a continuable child saves speed and localizes a stale choice', async () => {
  const failure = { ok: false, error: { code: 'model-selection/stale-model', message: 'host diagnostic' } } as const
  const pending = Promise.withResolvers<typeof failure>()
  let hold = true
  const { trigger, right, childSelections, clickSelection } = await renderSpeedPicker({
    child: true, beforeSelect: () => hold ? pending.promise : Promise.resolve(undefined),
  })
  fireEvent.click(trigger)
  fireEvent.click(screen.getByRole('menuitem', { name: 'Speed: Fast' }))
  const pane = screen.getByRole('group', { name: 'Speed' })
  const fast = within(pane).getByRole('button', { pressed: true, name: 'Fast' })
  fireEvent.keyDown(fast, { key: 'ArrowUp' })
  const standard = within(pane).getByRole('button', { pressed: false, name: 'Standard' })
  expect(document.activeElement).toBe(standard)
  fireEvent.click(standard)
  expect(standard.getAttribute('aria-disabled')).toBe('true')
  expect(document.activeElement).toBe(standard)
  fireEvent.click(standard)
  expect(childSelections).toMatchObject([{ speed: 'standard' }])
  pending.resolve(failure)
  expect(await screen.findByText(en['error.speedStale'])).toBeDefined()
  expect(right.getByRole('status', { name: 'Speed: Fast' })).toBeDefined()
  expect(document.activeElement).toBe(standard)

  hold = false
  await clickSelection(standard)
  expect(right.queryByRole('status')).toBeNull()
  expect(document.activeElement).toBe(standard)
})
