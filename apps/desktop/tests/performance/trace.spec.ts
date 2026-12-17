/** Synthetic Chromium feedback with reused local ids and unrelated display updates. */
import { expect, it } from 'vitest'
import { presentations, sanitizeTrace } from './trace.ts'

const click = { ts: 5000, pid: 1, tid: 2, name: 'motion-click', ph: 'I' }
const release = {
  ...click, ts: 2000, name: 'EventLatency', ph: 'b', id2: { local: '0x2' },
  args: { event_latency: { event_type: 'MOUSE_RELEASED', vsync_interval_ms: 8.333 } },
}

it('keeps only timing fields and known event vocabulary, even inside retained events', () => {
  const events = sanitizeTrace([
    { ...click, args: { url: 'hidden' }, cat: 'hidden' }, { ...click, name: 'hidden' },
    { ...release, id2: { ...release.id2, global: 'hidden' },
      args: { event_latency: { ...release.args.event_latency, path: 'hidden' } } },
    { ...release, id2: { local: 'hidden' } },
  ])
  expect(JSON.stringify(events)).not.toContain('hidden')
  expect(events).toContainEqual(expect.objectContaining(release))
  expect(events).toContainEqual(expect.objectContaining(click))
})

function frame(ts: number, pid = 1) {
  const pipeline = { ...click, pid, name: 'PipelineReporter', id2: { local: '0x3' } }
  return [
    { ...pipeline, ts: ts - 2000, ph: 'b', args: { frame_reporter: { state: 'STATE_PRESENTED_ALL' } } },
    { ...pipeline, ts, ph: 'e' }, { ...click, pid: 10, ts, name: 'Display::FrameDisplayed' },
  ]
}

const first = [release, click, ...frame(8000), { ...release, ts: 20000, ph: 'e', args: {} }, ...frame(20000)]
const second = first.map(e => ({ ...e, ts: e.ts + 500000 }))
it('pairs each release to its displayed renderer frame, with no invented gap for an instant switch', () => {
  const events = sanitizeTrace([...second, ...first, ...frame(25000, 9), ...frame(45000), ...frame(45000)])
  expect(presentations(events, 1)).toEqual([
    { firstFrameMs: 18, clickToFirstFrameMs: 15, frameGapsMs: [25], vsyncMs: 8.333 },
    { firstFrameMs: 18, clickToFirstFrameMs: 15, frameGapsMs: [], vsyncMs: 8.333 },
  ])
})

it('rejects dropped or unassociated feedback instead of using the next update', () => {
  for (const name of ['EventLatency', 'Display::FrameDisplayed', 'PipelineReporter']) {
    const incomplete = first.filter(e => e.name !== name || e.ts !== 20000)
    const events = sanitizeTrace([...incomplete, ...frame(22000), ...second])
    expect(() => presentations(events, 1)).toThrow(/presentation for sidebar click 1/)
  }
  const wrongRenderer = first.map(e => e.name === 'PipelineReporter' ? { ...e, pid: 3 } : e)
  expect(() => presentations(sanitizeTrace([...wrongRenderer, ...second]), 1)).toThrow(/presentation/)
  expect(() => presentations(sanitizeTrace(first), 1)).toThrow(/clicks and releases/)
})

it('does not borrow the completion of a later mouse move with the same async id', () => {
  const move = { ...release, ts: 18000, args: { event_latency: { event_type: 'MOUSE_MOVED' } } }
  expect(() => presentations(sanitizeTrace([...first, move, ...second]), 1)).toThrow(/presentation/)
})
