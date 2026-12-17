/** Renderer-specific input and presentation feedback from Chromium's JSON trace. */
import { z } from 'zod'

const names = ['motion-click', 'EventLatency', 'PipelineReporter', 'Display::FrameDisplayed'] as const
const event = z.object({
  ts: z.number().nonnegative(), pid: z.int(), tid: z.int(), name: z.enum(names), ph: z.enum(['I', 'b', 'e']),
  id2: z.object({ local: z.string().regex(/^0x[0-9a-f]{1,16}$/i) }).optional(),
  // Other input types and unpresented pipelines still occupy their ids until completion.
  args: z.object({
    event_latency: z.object({ event_type: z.literal('MOUSE_RELEASED'), vsync_interval_ms: z.number().positive() }).optional(),
    frame_reporter: z.object({ state: z.enum(['STATE_PRESENTED_ALL', 'STATE_PRESENTED_PARTIAL']) }).optional(),
  }).catch({}),
})
type Event = z.infer<typeof event>

/**
 * Strip process metadata, arbitrary marks, URLs, stacks and other payloads before retaining events.
 * @param batch CDP Tracing.dataCollected values.
 * @returns Only the numeric timings, correlation ids and whitelisted labels needed for replay.
 */
export function sanitizeTrace(batch: readonly unknown[]): Event[] {
  const events: Event[] = []
  for (const item of batch) {
    if (!item || typeof item !== 'object' || !('name' in item) || !names.some(name => item.name === name)) continue
    const parsed = event.safeParse(item)
    if (parsed.success) events.push(parsed.data)
  }
  return events
}

// Chromium reuses async ids within a process. Match each end once, in timestamp order.
function completions(events: Event[], name: Event['name']) {
  const pending = new Map<string, Event>()
  const completed = new Map<Event, number>()
  for (const item of events) {
    const id = item.id2?.local
    if (item.name !== name || !id) continue
    if (item.ph === 'b') pending.set(id, item)
    const start = pending.get(id)
    if (item.ph === 'e' && start) {
      completed.set(start, item.ts)
      pending.delete(id)
    }
  }
  return completed
}

/**
 * Require the release's EventLatency end, a presented renderer pipeline and display feedback to agree.
 * @param events Sanitized CDP batches from one isolated window, excluding warm-up.
 * @param repeats Expected pairs of alternating sidebar clicks.
 * @returns Latency and intervals between distinct presentations in the first 400 ms after each click.
 */
export function presentations(events: Event[], repeats: number) {
  const sorted = events.toSorted((a, b) => a.ts - b.ts)
  const clicks = sorted.filter(e => e.name === 'motion-click' && e.ph === 'I')
  const renderer = sorted.filter(e => e.pid === clicks[0]?.pid)
  const releases = renderer.filter(e => e.name === 'EventLatency' && e.ph === 'b' && e.args.event_latency)
  if (clicks.length !== 2 * repeats || releases.length !== clicks.length || clicks.some(c => c.pid !== clicks[0]!.pid)) {
    throw new Error(`Expected ${2 * repeats} clicks and releases in one renderer, got ${clicks.length}/${releases.length}`)
  }
  const ends = completions(renderer, 'EventLatency')
  const shown = new Set<number>()
  for (const [start, end] of completions(renderer, 'PipelineReporter')) {
    if (start.args.frame_reporter) shown.add(end)
  }
  const frames = [...new Set(sorted.filter(e => e.name === 'Display::FrameDisplayed' && e.ph === 'I' && shown.has(e.ts))
    .map(e => e.ts))]
  return clicks.map((click, i) => {
    const release = releases[i]!
    const first = ends.get(release)
    const limit = releases[i + 1]?.ts ?? Infinity
    if (release.ts > click.ts || first === undefined || first <= click.ts || first >= limit || !frames.includes(first)) {
      throw new Error(`Missing correlated presentation for sidebar click ${i + 1}`)
    }
    const times = frames.filter(ts => ts >= first && ts < Math.min(limit, click.ts + 400_000))
    return {
      firstFrameMs: (first - release.ts) / 1000, clickToFirstFrameMs: (first - click.ts) / 1000,
      vsyncMs: release.args.event_latency!.vsync_interval_ms,
      frameGapsMs: times.slice(1).map((ts, j) => (ts - times[j]!) / 1000),
    }
  })
}
