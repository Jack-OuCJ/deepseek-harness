/** Threshold-free sidebar summaries and comparison of two saved measurements. */
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { samplingPlan, scenarioName } from './desktop.ts'

const positive = z.number().positive()
const environment = z.object({
  width: positive, height: positive, dpr: positive, theme: z.string(), reducedMotion: z.boolean(),
  chromium: z.string(), platform: z.string(), arch: z.string(), cpu: z.string(),
})
const sample = z.object({
  direction: z.enum(['open', 'close']), firstFrameMs: positive, clickToFirstFrameMs: positive,
  frameGapsMs: z.array(positive), vsyncMs: positive, clipPx: z.number().nonnegative(),
})
const common = z.object({
  fixture: z.object({ turns: z.int().positive(), events: z.int().positive(), format: z.int().positive(),
    compression: z.string().min(1), source: z.string().regex(/^[a-f0-9]{64}$/) }),
  mode: z.enum(['quick', 'formal']), repeats: z.int().positive(), environment,
})
const longRun = common.extend({
  scenario: scenarioName.extract(['long', 'long-right', 'long-wide', 'long-right-wide']),
  wheelDeltaPx: z.number().negative(),
  samples: z.array(sample.extend({ scrollDeltaPx: z.number(), bottomDeltaPx: z.number() })),
})
const emptyRun = common.extend({
  scenario: scenarioName.extract(['empty', 'empty-right', 'empty-wide', 'empty-right-wide']),
  wheelDeltaPx: z.null(),
  samples: z.array(sample.extend({ scrollDeltaPx: z.null(), bottomDeltaPx: z.null() })),
})
const run = z.discriminatedUnion('scenario', [longRun, emptyRun])

/** Validated fixture and sample fields required for a comparable run. */
export type Run = z.infer<typeof run>

function stats(values: number[]) {
  const ordered = values.toSorted((a, b) => a - b)
  const n = ordered.length
  return {
    n, mean: ordered.reduce((total, x) => total + x, 0) / n,
    p50: ordered[Math.ceil(n * 0.5) - 1]!, p95: ordered[Math.ceil(n * 0.95) - 1]!, max: ordered[n - 1]!,
  }
}

function directionSummary(rows: Run['samples'][number][]) {
  const gaps = rows.flatMap(row => row.frameGapsMs)
  return {
    firstFrameMs: stats(rows.map(row => row.firstFrameMs)),
    clickToFirstFrameMs: stats(rows.map(row => row.clickToFirstFrameMs)),
    frameGapMs: gaps.length ? stats(gaps) : null,
    maxClipPx: Math.max(...rows.map(row => row.clipPx)),
    maxBottomDriftPx: rows[0]!.bottomDeltaPx === null ? null : Math.max(...rows.map(row => Math.abs(row.bottomDeltaPx!))),
  }
}

/**
 * @param input Alternating, warmed samples from one Desktop window.
 * @returns All samples and per-direction nearest-rank statistics. Single frames contribute no intervals.
 */
export function summarize(input: unknown) {
  const parsed = run.safeParse(input)
  if (!parsed.success) throw new Error('Incomplete sidebar samples', { cause: parsed.error })
  const data = parsed.data
  samplingPlan([data.mode, data.scenario, String(data.repeats)])
  if (data.samples.length !== data.repeats * 2
    || data.samples.some((row, i) => row.direction !== (i % 2 ? 'close' : 'open')
      || row.firstFrameMs < row.clickToFirstFrameMs)) throw new Error('Incomplete or inconsistent sidebar samples')
  const open = directionSummary(data.samples.filter(row => row.direction === 'open'))
  const close = directionSummary(data.samples.filter(row => row.direction === 'close'))
  return { ...data, measurementVersion: 1, summary: { open, close }, clipped: Math.max(open.maxClipPx, close.maxClipPx) > 1 }
}

function read(input: unknown) {
  z.object({ measurementVersion: z.literal(1) }).parse(input)
  return summarize(input)
}

/**
 * @param before Saved baseline measurement, with or without additional evidence metadata.
 * @param after Candidate measured under the same conditions.
 * @returns Recomputed summaries, after-minus-before latencies, and after/before ratios.
 */
export function compare(before: unknown, after: unknown) {
  const a = read(before)
  const b = read(after)
  const rates = new Set([...a.samples, ...b.samples].map(row => Math.round(1000 / row.vsyncMs)))
  if (a.mode !== b.mode || a.repeats !== b.repeats || a.scenario !== b.scenario
    || !isDeepStrictEqual(a.fixture, b.fixture) || !isDeepStrictEqual(a.environment, b.environment) || rates.size !== 1) {
    throw new Error('Incompatible sidebar measurements: match the fixture, plan, runtime, viewport, theme and refresh rate')
  }
  function diff(direction: 'open' | 'close') {
    const from = a.summary[direction]
    const to = b.summary[direction]
    return {
      before: from, after: to,
      firstFrameP50DeltaMs: to.firstFrameMs.p50 - from.firstFrameMs.p50,
      firstFrameP50Ratio: to.firstFrameMs.p50 / from.firstFrameMs.p50,
    }
  }
  return {
    scenario: a.scenario, mode: a.mode, repeats: a.repeats,
    wheelDeltaPx: { before: a.wheelDeltaPx, after: b.wheelDeltaPx }, open: diff('open'), close: diff('close'),
  }
}
