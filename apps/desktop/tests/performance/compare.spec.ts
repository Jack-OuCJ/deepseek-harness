/** Comparison of persisted sidebar measurements, not precomputed summaries. */
import { expect, it } from 'vitest'
import { compare, summarize } from './compare.ts'

const sample = {
  firstFrameMs: 33, clickToFirstFrameMs: 31, frameGapsMs: [12, 25], vsyncMs: 8.333,
  scrollDeltaPx: 42, bottomDeltaPx: -1, clipPx: 0,
}
const run = {
  mode: 'formal' as const, scenario: 'long' as const, repeats: 1, wheelDeltaPx: -360,
  fixture: { turns: 100, events: 1102, format: 4, compression: 'zstd', source: 'a'.repeat(64) },
  environment: {
    width: 1280, height: 820, dpr: 2, theme: 'light', reducedMotion: false, chromium: '152.0',
    platform: 'darwin', arch: 'arm64', cpu: 'test',
  },
  samples: [
    { ...sample, direction: 'open' as const },
    { ...sample, direction: 'close' as const, frameGapsMs: [], clipPx: 2 },
  ],
}

it('keeps clipped samples and reports no intervals for a single presented frame', () => {
  const result = summarize(run)
  expect(result.clipped).toBe(true)
  expect(result.summary.open).toMatchObject({ firstFrameMs: { p50: 33 }, frameGapMs: { p50: 12, p95: 25 } })
  expect(result.summary.close).toMatchObject({ frameGapMs: null, maxClipPx: 2 })
})

it('recomputes both directions from samples and reports first-frame regressions as positive deltas', () => {
  const before = summarize(run)
  const after = { ...before, samples: before.samples.map(row => ({ ...row, firstFrameMs: 66 })) }
  expect(compare(before, after).open).toMatchObject({
    before: { firstFrameMs: { p50: 33 } }, after: { firstFrameMs: { p50: 66 } },
    firstFrameP50DeltaMs: 33, firstFrameP50Ratio: 2,
  })
})

it('rejects changed scenarios, environments, refresh rates and missing or inconsistent samples', () => {
  const before = summarize(run)
  for (const change of [
    { fixture: { ...run.fixture, turns: 99 } }, { fixture: { ...run.fixture, source: 'b'.repeat(64) } },
    { scenario: 'long-right' }, { mode: 'quick' }, { repeats: 2 }, { wheelDeltaPx: null },
    { environment: { ...run.environment, dpr: 1 } }, { samples: run.samples.toReversed() },
    { samples: run.samples.map(row => ({ ...row, vsyncMs: 16.67 })) },
    { samples: run.samples.map(row => ({ ...row, bottomDeltaPx: null })) },
  ]) expect(() => compare(before, { ...before, ...change })).toThrow(/incompatible|incomplete/i)
})
