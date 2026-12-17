/** Warm macOS Desktop sidebar diagnostic. The caller owns the isolated Electron application. */
import { writeFile } from 'node:fs/promises'
import { cpus } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { CDPSession, Page } from 'playwright'
import { scenarioState, sidebar } from './desktop.ts'
import { summarize, type Run } from './compare.ts'
import { presentations, sanitizeTrace } from './trace.ts'

interface State {
  sidebar: number
  content: number
  overflow: number
  scroll: { top: number; bottom: number } | null
}

/**
 * @param before Geometry immediately before the click.
 * @param after Settled geometry; collapsed macOS sidebars deliberately retain hidden content.
 * @returns Horizontal clipping and signed scroll changes, in CSS pixels.
 */
export function geometry(before: State, after: State) {
  if ((before.sidebar === 0) === (after.sidebar === 0)) throw new Error('Sidebar width did not switch')
  const direction = after.sidebar ? 'open' as const : 'close' as const
  const clipped = after.sidebar ? after.content - after.sidebar : 0
  const a = before.scroll
  const b = after.scroll
  return {
    direction, clipPx: Math.max(0, clipped, after.overflow),
    scrollDeltaPx: a && b ? b.top - a.top : null, bottomDeltaPx: a && b ? b.bottom - a.bottom : null,
  }
}

async function snapshot(page: Page, scenario: Run['scenario']): Promise<State> {
  return page.evaluate(({ long, right }) => {
    const column = document.querySelector('[data-slot="sidebar"]')?.parentElement
    const frame = column?.parentElement
    const chat = document.querySelector<HTMLElement>('[data-conversation-scroll]')
    if (!frame || !column || document.hidden || frame.hasAttribute('data-sidebar-drawer')
      || frame.hasAttribute('data-rightbar-collapsed') === right
      || !!chat?.querySelector('[data-chat-flow-key]') !== long) throw new Error('Unexpected Desktop scenario or hidden window')
    const sidebar = column.getBoundingClientRect().width
    if (frame.hasAttribute('data-sidebar-collapsed') !== (sidebar === 0)) throw new Error('Unsettled sidebar geometry')
    let overflow = document.documentElement.scrollWidth - innerWidth
    if (chat) {
      const box = chat.getBoundingClientRect()
      overflow = Math.max(overflow, chat.scrollWidth - chat.clientWidth, box.right - innerWidth, sidebar - box.left)
      for (const node of chat.querySelectorAll('[data-chat-flow-key], [data-composer-seat]')) {
        const row = node.getBoundingClientRect()
        if (row.width && row.bottom > box.top && row.top < box.bottom) {
          overflow = Math.max(overflow, box.left - row.left, row.right - box.right)
        }
      }
    }
    const scroll = long && chat ? { top: chat.scrollTop, bottom: chat.scrollHeight - chat.clientHeight - chat.scrollTop } : null
    const content = column.querySelector('[data-sidebar-toggle]')?.parentElement?.closest('[data-slot="sidebar"] > *')
    return { sidebar, content: content?.getBoundingClientRect().width ?? column.scrollWidth, overflow, scroll }
  }, scenarioState(scenario))
}

async function stop(cdp: CDPSession) {
  const done = Promise.withResolvers<boolean>()
  cdp.once('Tracing.tracingComplete', (result) => { done.resolve(result.dataLossOccurred) })
  const timer = setTimeout(() => { done.reject(new Error('Desktop trace did not flush')) }, 15_000)
  try {
    const [, lost] = await Promise.all([cdp.send('Tracing.end'), done.promise])
    if (lost) throw new Error('Chromium dropped trace data; reduce the number of repetitions')
  } finally { clearTimeout(timer) }
}

async function scrollUp(page: Page) {
  const chat = page.locator('[data-conversation-scroll]').first()
  // The left gutter contains a separate turn navigator that can consume the wheel.
  const { top, x } = await chat.evaluate(node => ({ top: node.scrollTop, x: node.clientWidth / 2 }))
  await chat.hover({ position: { x, y: 180 } })
  await page.mouse.wheel(0, -360)
  await page.waitForFunction(start => document.querySelector('[data-conversation-scroll]')!.scrollTop < start,
    top, { timeout: 5000 })
  return await chat.evaluate(node => node.scrollTop) - top
}

/**
 * Exclude one warm-up pair and wheel separately after recording. Restore the collapsed sidebar and
 * scroll position before returning. Discard the isolated window on failure, including cleanup failure.
 * @param page Visible macOS Desktop window prepared with the requested synthetic scenario.
 * @param options Run plan and private, per-scenario directory for an exclusively created trace.json.
 * @returns Samples and summaries. Rejects missing or uncorrelated presentation feedback.
 */
export async function measure(page: Page, options: {
  directory: string
  repeats: number
  scenario: Run['scenario']
  fixture: Run['fixture']
  mode: 'quick' | 'formal'
}) {
  const { scenario, repeats, mode, directory } = options
  const initial = await snapshot(page, scenario)
  if (initial.sidebar) throw new Error('Start with the sidebar collapsed')
  const environment = await page.evaluate(() => ({
    width: innerWidth, height: innerHeight, dpr: devicePixelRatio, theme: document.documentElement.style.colorScheme,
    reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
    chromium: navigator.userAgent.match(/Chrome\/([\d.]+)/)?.[1] ?? '',
  }))
  const { open, close } = sidebar(page)
  const traceEvents: ReturnType<typeof sanitizeTrace> = []
  const rows: ReturnType<typeof geometry>[] = []
  await using _restore = { async [Symbol.asyncDispose]() {
    if (await close.isVisible()) await close.click({ timeout: 5000 })
    await open.waitFor({ timeout: 5000 })
    if (initial.scroll) {
      await page.locator('[data-conversation-scroll]').first().evaluate((node, bottom) => {
        node.scrollTop = node.scrollHeight - node.clientHeight - bottom
      }, initial.scroll.bottom)
      const restored = await snapshot(page, scenario)
      if (!restored.scroll || Math.abs(restored.scroll.bottom - initial.scroll.bottom) > 1) {
        throw new Error('Conversation scroll position was not restored')
      }
    }
  } }
  let previous = initial
  async function toggle(expand: boolean) {
    await (expand ? open : close).click({ timeout: 5000 })
    // Pace inputs outside the trace analysis window. Check the actual state independently.
    await delay(450)
    await (expand ? close : open).waitFor({ timeout: 5000 })
    const next = await snapshot(page, scenario)
    const row = geometry(previous, next)
    previous = next
    return row
  }
  await toggle(true)
  await toggle(false)
  await using listener = await page.evaluateHandle(() => {
    const controller = new AbortController()
    document.addEventListener('click', (event) => {
      if (event.isTrusted && event.target instanceof Element && event.target.closest('[data-sidebar-toggle],[data-sidebar-opener]')) {
        performance.mark('motion-click')
      }
    }, { signal: controller.signal, capture: true })
    return controller
  })
  {
    await using _marks = { [Symbol.asyncDispose]: () => listener.evaluate((controller) => {
      controller.abort()
      performance.clearMarks('motion-click')
    }) }
    const cdp = await page.context().newCDPSession(page)
    await using _detach = { [Symbol.asyncDispose]: () => cdp.detach() }
    cdp.on('Tracing.dataCollected', ({ value }) => {
      for (const item of sanitizeTrace(value)) traceEvents.push(item)
    })
    await cdp.send('Tracing.start', {
      categories: '-*,blink.user_timing,benchmark,cc,viz,disabled-by-default-devtools.timeline.frame',
      transferMode: 'ReportEvents',
    })
    await using _flush = { [Symbol.asyncDispose]: () => stop(cdp) }
    for (let i = 0; i < repeats; i++) rows.push(await toggle(true), await toggle(false))
  }
  const trace = 'trace.json'
  await writeFile(join(directory, trace), JSON.stringify({ traceEvents }), { flag: 'wx', mode: 0o600 })
  const samples = presentations(traceEvents, repeats).map((timing, i) => ({ ...timing, ...rows[i]! }))
  const wheelDeltaPx = initial.scroll ? await scrollUp(page) : null
  return { trace, ...summarize({
    scenario, mode, repeats, samples, wheelDeltaPx, fixture: options.fixture,
    environment: { ...environment, platform: process.platform, arch: process.arch, cpu: cpus()[0]!.model },
  }) }
}
