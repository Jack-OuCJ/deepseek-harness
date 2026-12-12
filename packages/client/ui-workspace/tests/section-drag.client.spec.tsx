// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSectionDrag } from '../src/client/rows/section-drag.ts'
import type { SidebarSection } from '../src/client/stores.ts'

const SECTIONS = [
  { id: 'pinned', top: 0, height: 30 },
  { id: 'projects', top: 30, height: 90 },
  { id: 'tasks', top: 120, height: 30 },
  { id: 'recent', top: 150, height: 40 },
] as const

type FixtureProps = {
  onMove: Parameters<typeof useSectionDrag>[0]
  nested: boolean
  omit?: SidebarSection
}

function Fixture({ onMove, nested, omit }: FixtureProps) {
  const { bind, dragging, over } = useSectionDrag(onMove)
  const [folded, setFolded] = useState<SidebarSection | null>(null)
  return (
    <div data-testid="viewport" data-sidebar-scrollport={nested ? '' : undefined}>
      <div data-testid="list" data-sidebar-list-area="">
        {SECTIONS.filter(({ id }) => id !== omit).map(({ id }) => (
          <section key={id} data-testid={id} data-sidebar-section={id}
            data-dragging={dragging === id ? '' : undefined} data-insertion={over?.id === id ? over.side : undefined}>
            <button type="button" aria-expanded={folded !== id} {...bind(id)}
              onClick={() => { setFolded(old => old === id ? null : id) }}>{id}</button>
            {folded !== id && <div>{id} content</div>}
          </section>
        ))}
      </div>
      <button type="button" {...bind('projects')}>Outside the list</button>
    </div>
  )
}

function setup({ nested = false, height = 220, hidden }: { nested?: boolean; height?: number; hidden?: SidebarSection } = {}) {
  const onMove = vi.fn<FixtureProps['onMove']>()
  const view = render(<Fixture onMove={onMove} nested={nested} />)
  const viewport = screen.getByTestId('viewport')
  const list = screen.getByTestId('list')
  const offset = () => nested ? 30 - viewport.scrollTop : 0
  const captures = new Map<HTMLElement, number>()
  const section = (id: SidebarSection) => screen.getByTestId(id)
  const title = (id: SidebarSection) => screen.getByRole('button', { name: id })
  vi.spyOn(viewport, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, 100, height))
  vi.spyOn(list, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, offset(), 100, height))
  Object.defineProperties(viewport, { clientHeight: { value: height }, scrollHeight: { value: height + 30 } })
  Object.defineProperties(list, { clientHeight: { value: height }, scrollHeight: { value: 190 } })
  for (const { id, top, height: sectionHeight } of SECTIONS) {
    vi.spyOn(section(id), 'getBoundingClientRect').mockImplementation(() =>
      id === hidden ? new DOMRect() : new DOMRect(0, offset() + top - list.scrollTop, 100, sectionHeight))
    const button = title(id)
    Object.defineProperties(button, {
      setPointerCapture: { configurable: true, value: (pointerId: number) => captures.set(button, pointerId) },
      hasPointerCapture: { value: (pointerId: number) => captures.get(button) === pointerId },
      releasePointerCapture: { value: () => captures.delete(button) },
    })
  }
  const omit = (id: SidebarSection) => { view.rerender(<Fixture onMove={onMove} nested={nested} omit={id} />) }
  return { ...view, onMove, viewport, list, section, title, captures, omit }
}

function pointer(kind: string, target: HTMLElement | Window | Document, y: number, init: PointerEventInit = {}) {
  return fireEvent(target, new PointerEvent(kind, {
    bubbles: true, cancelable: true, button: 0, pointerId: 1, isPrimary: true, clientX: 20, clientY: y, ...init,
  }))
}

const tick = (ms: number) => { act(() => { vi.advanceTimersByTime(ms) }) }
const frame = () => { act(() => { vi.advanceTimersToNextFrame() }) }

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('sidebar section long press', () => {
  it('leaves short pointer clicks and keyboard activations on the disclosure button', () => {
    const { onMove, section, title } = setup()
    const button = title('projects')
    pointer('pointerdown', button, 40)
    tick(299)
    expect(section('projects').hasAttribute('data-dragging')).toBe(false)
    pointer('pointerup', button, 40)
    fireEvent.click(button, { detail: 1 })
    expect(button.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(button, { detail: 0 })
    expect(button.getAttribute('aria-expanded')).toBe('true')
    tick(300)
    expect(onMove).not.toHaveBeenCalled()
  })

  it('captures at 300 ms, previews either edge, and drops once without folding', () => {
    const { captures, onMove, section, title } = setup()
    const button = title('projects')
    pointer('pointerdown', button, 40)
    pointer('pointermove', button, 44)
    tick(299)
    expect(captures.size).toBe(0)
    tick(1)
    expect(captures.get(button)).toBe(1)
    expect(section('projects').hasAttribute('data-dragging')).toBe(true)
    expect(section('projects').hasAttribute('data-insertion')).toBe(false)

    pointer('pointerdown', title('tasks'), 124, { pointerId: 2, isPrimary: false })
    pointer('pointermove', window, 124, { pointerId: 2 })
    pointer('pointerup', window, 124, { pointerId: 2 })
    expect(section('tasks').hasAttribute('data-insertion')).toBe(false)
    pointer('pointermove', window, 124)
    expect(section('tasks').getAttribute('data-insertion')).toBe('before')
    pointer('pointermove', window, 144)
    expect(section('tasks').getAttribute('data-insertion')).toBe('after')
    pointer('pointermove', window, 145)
    expect(fireEvent.contextMenu(button)).toBe(false)
    pointer('pointerup', window, 145)
    expect(onMove.mock.calls).toEqual([['projects', 'tasks', 'after']])
    expect(captures.size).toBe(0)
    expect(section('tasks').hasAttribute('data-insertion')).toBe(false)
    expect(section('projects').hasAttribute('data-dragging')).toBe(false)

    fireEvent.click(button, { detail: 0 })
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(fireEvent.click(button, { detail: 1 })).toBe(false)
    expect(button.getAttribute('aria-expanded')).toBe('false')
    pointer('pointerdown', button, 40)
    pointer('pointerup', button, 40)
    fireEvent.click(button, { detail: 1 })
    expect(button.getAttribute('aria-expanded')).toBe('true')
  })

  it('does not start a drag after early movement, a secondary press, or a press outside the list', () => {
    const { onMove, section, title } = setup()
    const button = title('projects')
    pointer('pointerdown', button, 40)
    pointer('pointermove', window, 48)
    tick(300)
    expect(section('projects').hasAttribute('data-dragging')).toBe(false)
    pointer('pointerdown', button, 40, { button: 2 })
    pointer('pointerdown', button, 40, { pointerId: 2, isPrimary: false })
    pointer('pointerdown', screen.getByRole('button', { name: 'Outside the list' }), 40)
    tick(300)
    expect(section('projects').hasAttribute('data-dragging')).toBe(false)
    expect(fireEvent.contextMenu(button)).toBe(true)
    expect(fireEvent.dragStart(button)).toBe(false)
    expect(onMove).not.toHaveBeenCalled()
  })

  it.each(['pointercancel', 'lostpointercapture', 'escape', 'blur', 'outside'] as const)('cancels on %s without a drop or a fold', (reason) => {
    const { captures, onMove, section, title } = setup()
    const button = title('projects')
    pointer('pointerdown', button, 40)
    tick(300)
    pointer('pointermove', window, 124)
    expect(section('tasks').getAttribute('data-insertion')).toBe('before')
    if (reason === 'escape') {
      fireEvent.keyDown(window, { key: 'Enter' })
      expect(fireEvent.keyDown(window, { key: 'Escape' })).toBe(false)
    } else if (reason === 'blur') {
      fireEvent.blur(window)
    } else if (reason === 'outside') {
      pointer('pointermove', window, 124, { clientX: 120 })
      expect(section('tasks').hasAttribute('data-insertion')).toBe(false)
      pointer('pointerup', window, 124, { clientX: 120 })
    } else {
      pointer(reason, button, 124, { pointerId: 2 })
      expect(section('projects').hasAttribute('data-dragging')).toBe(true)
      pointer(reason, button, 124)
    }
    pointer('pointerup', window, 124)
    expect(captures.size).toBe(0)
    expect(section('tasks').hasAttribute('data-insertion')).toBe(false)
    expect(section('projects').hasAttribute('data-dragging')).toBe(false)
    fireEvent.click(button, { detail: 1 })
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(onMove).not.toHaveBeenCalled()
  })

  it('scrolls the outer viewport first when dragging down and the list first when dragging up', () => {
    const { list, onMove, section, title, viewport } = setup({ nested: true, height: 100 })
    pointer('pointerdown', title('pinned'), 40)
    tick(300)
    pointer('pointermove', window, 105)
    frame()
    expect(viewport.scrollTop).toBe(16)
    expect(list.scrollTop).toBe(0)
    frame()
    expect(viewport.scrollTop).toBe(30)
    expect(list.scrollTop).toBe(2)
    for (let index = 0; index < 8; index++) frame()
    expect(list.scrollTop).toBe(90)
    expect(section('recent').getAttribute('data-insertion')).toBe('after')
    pointer('pointerup', window, 105)
    expect(onMove).toHaveBeenLastCalledWith('pinned', 'recent', 'after')

    pointer('pointerdown', title('recent'), 70)
    tick(300)
    pointer('pointermove', window, -4)
    frame()
    expect(viewport.scrollTop).toBe(30)
    expect(list.scrollTop).toBe(74)
    for (let index = 0; index < 8; index++) frame()
    expect(viewport.scrollTop).toBe(0)
    expect(list.scrollTop).toBe(0)
    expect(section('pinned').getAttribute('data-insertion')).toBe('before')
    pointer('pointerup', window, -4)
    expect(onMove).toHaveBeenLastCalledWith('recent', 'pinned', 'before')
  })

  it('ignores hidden sections and stops a pending scroll when the pointer returns to the middle', () => {
    const { list, onMove, section, title } = setup({ height: 100, hidden: 'projects' })
    pointer('pointerdown', title('pinned'), 10)
    tick(300)
    pointer('pointermove', window, 105)
    expect(section('tasks').getAttribute('data-insertion')).toBe('before')
    pointer('pointermove', window, 50)
    expect(section('projects').hasAttribute('data-insertion')).toBe(false)
    frame()
    expect(list.scrollTop).toBe(0)
    pointer('pointerup', window, 50)
    expect(onMove).not.toHaveBeenCalled()
  })

  it('cancels a pending press when Escape is used without intercepting the key', () => {
    const { captures, section, title } = setup()
    pointer('pointerdown', title('projects'), 40)
    expect(fireEvent.keyDown(window, { key: 'Escape' })).toBe(true)
    tick(300)
    expect(captures.size).toBe(0)
    expect(section('projects').hasAttribute('data-dragging')).toBe(false)
  })

  it.each(['hold', 'move', 'scroll'] as const)('cancels when the source disappears before %s', (stage) => {
    const { captures, list, omit, onMove, section, title } = setup({ height: 100 })
    pointer('pointerdown', title('projects'), 40)
    if (stage !== 'hold') tick(300)
    if (stage === 'scroll') pointer('pointermove', window, 105)
    omit('projects')
    if (stage === 'hold') tick(300)
    if (stage === 'move') pointer('pointermove', window, 105)
    if (stage === 'scroll') frame()
    expect(captures.size).toBe(0)
    expect(section('tasks').hasAttribute('data-insertion')).toBe(false)
    expect(list.scrollTop).toBe(0)
    pointer('pointerup', window, 125)
    expect(onMove).not.toHaveBeenCalled()
  })

  it.each([
    { failure: new DOMException('Pointer no longer active', 'NotFoundError'), recover: true },
    { failure: new DOMException('Pointer lock active', 'InvalidStateError'), recover: false },
    { failure: new Error('Pointer capture failed'), recover: false },
  ])('cleans up when pointer capture fails with $failure.name', ({ failure, recover }) => {
    const { onMove, section, title } = setup()
    const button = title('projects')
    const capture = vi.fn(() => { throw failure })
    Object.defineProperty(button, 'setPointerCapture', { value: capture })
    pointer('pointerdown', button, 40)
    if (recover) tick(300)
    else expect(() => { tick(300) }).toThrow(failure)
    pointer('pointerup', window, 125)
    expect(section('projects').hasAttribute('data-dragging')).toBe(false)
    expect(onMove).not.toHaveBeenCalled()
    fireEvent.click(button, { detail: 1 })
    expect(button.getAttribute('aria-expanded')).toBe('false')
  })

  it('cleans up a queued hold and a running scroll when their owner unmounts', () => {
    const pending = setup()
    pointer('pointerdown', pending.title('projects'), 40)
    pending.unmount()
    tick(300)
    expect(pending.captures.size).toBe(0)
    expect(pending.onMove).not.toHaveBeenCalled()

    const active = setup({ height: 100 })
    pointer('pointerdown', active.title('projects'), 40)
    tick(300)
    pointer('pointermove', window, 104)
    frame()
    expect(active.list.scrollTop).toBe(16)
    active.unmount()
    frame()
    pointer('pointerup', window, 104)
    expect(active.list.scrollTop).toBe(16)
    expect(active.captures.size).toBe(0)
    expect(active.onMove).not.toHaveBeenCalled()
  })
})
