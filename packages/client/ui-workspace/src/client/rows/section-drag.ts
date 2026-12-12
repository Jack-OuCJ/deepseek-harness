/** Long-press reordering for the workspace sidebar's section headers. */
import { useEffect, useRef, useState } from 'react'
import type { ButtonHTMLAttributes, PointerEvent as ReactPointerEvent } from 'react'
import type { SidebarSection } from '../stores.ts'

const HOLD_MS = 300
const PRESS_SLOP = 6
const SCROLL_EDGE = 32
const SCROLL_STEP = 16

type Drop = { id: SidebarSection; side: 'before' | 'after' }
type Bounds = Pick<DOMRect, 'top' | 'bottom' | 'left' | 'right'>
type DragProps = Pick<ButtonHTMLAttributes<HTMLButtonElement>, 'onPointerDown' | 'onClickCapture' | 'onContextMenu' | 'onDragStart'>

function visibleBounds(list: HTMLElement, viewport: HTMLElement): Bounds {
  const inner = list.getBoundingClientRect()
  const outer = viewport.getBoundingClientRect()
  return {
    top: Math.max(inner.top, outer.top), bottom: Math.min(inner.bottom, outer.bottom),
    left: Math.max(inner.left, outer.left), right: Math.min(inner.right, outer.right),
  }
}

function nearestDrop(list: HTMLElement, source: SidebarSection, y: number): Drop | null {
  let nearest: Drop | null = null
  let distance = Infinity
  for (const section of list.querySelectorAll<HTMLElement>(':scope > [data-sidebar-section]')) {
    const rect = section.getBoundingClientRect()
    if (rect.height === 0) continue
    const gap = Math.max(rect.top - y, y - rect.bottom, 0)
    if (gap >= distance) continue
    // The section renderer writes SidebarSection ids to these direct children.
    const id = section.dataset.sidebarSection as SidebarSection
    const side = y < (rect.top + rect.bottom) / 2 ? 'before' : 'after'
    nearest = id === source ? null : { id, side }
    distance = gap
  }
  return nearest
}

function scrollClamped(element: HTMLElement, delta: number): number {
  const before = element.scrollTop
  element.scrollTop = Math.max(0, Math.min(before + delta, element.scrollHeight - element.clientHeight))
  return element.scrollTop - before
}

/**
 * Bind the drag gesture to each section's existing disclosure button. The list's direct children carry the section ids.
 * @param onMove Called once when an active pointer drops on another section; cancelled gestures never call it.
 * @returns Button bindings (without `onClick`), the dragged section id, and the current insertion target.
 */
export function useSectionDrag(onMove: (source: SidebarSection, target: SidebarSection, side: Drop['side']) => void): {
  bind: (id: SidebarSection) => DragProps
  dragging: SidebarSection | null
  over: Drop | null
} {
  const stopGesture = useRef<(() => void) | null>(null)
  const suppressClick = useRef<HTMLButtonElement | null>(null)
  const [preview, setPreview] = useState<{ dragging: SidebarSection; over: Drop | null } | null>(null)
  useEffect(() => () => stopGesture.current?.(), [])

  const start = (source: SidebarSection, event: ReactPointerEvent<HTMLButtonElement>): void => {
    if (stopGesture.current !== null) return
    suppressClick.current = null
    if (event.button !== 0 || !event.isPrimary) return
    const button = event.currentTarget
    const list = button.closest<HTMLElement>('[data-sidebar-list-area]')
    if (list === null) return
    const viewport = list.closest<HTMLElement>('[data-sidebar-scrollport]') ?? list
    const { pointerId, clientX, clientY } = event
    const controller = new AbortController()
    const { signal } = controller
    const listeners = { capture: true, signal }
    let x = clientX
    let y = clientY
    let dragging = false
    let frame: number | undefined

    const inLane = (bounds: Bounds): boolean => x >= bounds.left && x <= bounds.right && bounds.top < bounds.bottom
    const targetAt = (bounds: Bounds): Drop | null =>
      inLane(bounds) ? nearestDrop(list, source, Math.max(bounds.top, Math.min(y, bounds.bottom))) : null
    const paint = (bounds: Bounds): void => {
      const over = targetAt(bounds)
      setPreview(current => current?.dragging === source && current.over?.id === over?.id && current.over?.side === over?.side
        ? current : { dragging: source, over })
    }
    const scrollDelta = (bounds: Bounds): number => {
      if (!inLane(bounds)) return 0
      const edge = Math.min(SCROLL_EDGE, (bounds.bottom - bounds.top) / 2)
      const depth = Math.max(0, y - bounds.bottom + edge) - Math.max(0, bounds.top + edge - y)
      return Math.sign(depth) * Math.min(SCROLL_STEP, Math.ceil(Math.abs(depth)))
    }
    const stop = (): void => {
      stopGesture.current = null
      controller.abort()
      clearTimeout(hold)
      if (frame !== undefined) cancelAnimationFrame(frame)
      if (button.hasPointerCapture(pointerId)) button.releasePointerCapture(pointerId)
    }
    const cancel = (): void => {
      stop()
      if (dragging) setPreview(null)
    }
    const scroll = (): void => {
      frame = undefined
      if (!button.isConnected) { cancel(); return }
      const delta = scrollDelta(visibleBounds(list, viewport))
      if (delta === 0) return
      // Down scrolls the navigation away first; up exhausts the list before revealing it.
      const first = delta > 0 ? viewport : list
      const second = delta > 0 ? list : viewport
      const moved = scrollClamped(first, delta)
      const rest = delta - moved
      const transferred = first !== second && rest !== 0 ? scrollClamped(second, rest) : 0
      if (moved === 0 && transferred === 0) return
      paint(visibleBounds(list, viewport))
      frame = requestAnimationFrame(scroll)
    }
    const hold = window.setTimeout(() => {
      if (!button.isConnected) { stop(); return }
      try {
        button.setPointerCapture(pointerId)
      } catch (error) {
        stop()
        if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error
        return
      }
      dragging = true
      suppressClick.current = button
      paint(visibleBounds(list, viewport))
    }, HOLD_MS)
    stopGesture.current = stop
    window.addEventListener('pointermove', (move) => {
      if (move.pointerId !== pointerId) return
      x = move.clientX
      y = move.clientY
      if (!dragging) {
        if (Math.hypot(x - clientX, y - clientY) > PRESS_SLOP) stop()
        return
      }
      if (!button.isConnected) { cancel(); return }
      const bounds = visibleBounds(list, viewport)
      paint(bounds)
      if (frame === undefined && scrollDelta(bounds) !== 0) frame = requestAnimationFrame(scroll)
    }, listeners)
    window.addEventListener('pointerup', (up) => {
      if (up.pointerId !== pointerId) return
      x = up.clientX
      y = up.clientY
      const over = dragging && button.isConnected ? targetAt(visibleBounds(list, viewport)) : null
      cancel()
      if (over !== null) onMove(source, over.id, over.side)
    }, listeners)
    window.addEventListener('pointercancel', (event) => {
      if (event.pointerId === pointerId) cancel()
    }, listeners)
    window.addEventListener('lostpointercapture', (event) => {
      if (event.pointerId === pointerId && event.target === button) cancel()
    }, listeners)
    window.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return
      if (dragging) { event.preventDefault(); event.stopPropagation() }
      cancel()
    }, listeners)
    window.addEventListener('blur', cancel, { signal })
  }

  const bind = (id: SidebarSection): DragProps => ({
    onPointerDown: (event) => { start(id, event) },
    onClickCapture: (event) => {
      // Native keyboard and assistive-technology activations have no click count.
      if (event.detail === 0 || suppressClick.current !== event.currentTarget) return
      suppressClick.current = null
      event.preventDefault()
      event.stopPropagation()
    },
    onContextMenu: (event) => {
      if (suppressClick.current === event.currentTarget) event.preventDefault()
    },
    onDragStart: (event) => { event.preventDefault() },
  })
  return { bind, dragging: preview?.dragging ?? null, over: preview?.over ?? null }
}
