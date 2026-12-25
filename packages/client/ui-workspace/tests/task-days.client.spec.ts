import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en, zh } from '../src/client/locales.ts'
import { taskDay, taskDayLabel, todayKey } from '../src/client/task-days.ts'

const at = (day: number): number => new Date(2026, 11, day, 12).getTime()
const workspace = (overrides: Partial<WorkspaceView> = {}): WorkspaceView => ({
  workspaceId: 'task' as WorkspaceView['workspaceId'],
  defaultEnvironmentId: 'env-task' as WorkspaceView['defaultEnvironmentId'],
  title: '[Agent] Example task',
  path: '/work/task',
  sessionIds: [],
  createdAt: new Date(at(11)).toISOString(),
  updatedAt: new Date(at(12)).toISOString(),
  ...overrides,
})

const chinese = makeTranslate(zh)
const english = makeTranslate(en)

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('taskDay', () => {
  it.each(['Ordinary project', 'Not an [Agent] task'])('does not classify the project titled %s as a task', (title) => {
    expect(taskDay(workspace({ title, path: '/work/20261210/task' }), at(12))).toBeUndefined()
  })

  it.each([
    '/custom/run-folder/20261210/task',
    'C:\\custom\\run-folder\\20261210\\task',
    '\\\\server\\share\\20261210\\task\\',
  ])('prefers the date of the immediate parent folder in %s', (path) => {
    expect(taskDay(workspace({ path }), at(12))).toBe('20261210')
  })

  it.each([
    '/work/task',
    '/work/20261210/nested/task',
    '/work/name\\20261210\\task',
    '/work/20261210',
    '/work/20260230/task',
    '/work/20261301/task',
  ])('uses the local creation day rather than last update when %s has no dated parent', (path) => {
    vi.stubEnv('TZ', 'America/New_York')
    expect(taskDay(workspace({ path, createdAt: '2026-12-10T02:00:00.000Z' }), at(12))).toBe('20261209')
  })

  it('keeps today and six prior days but groups seven days ago and older under Earlier', () => {
    expect(taskDay(workspace({ path: '/work/20261212/task' }), at(12))).toBe('20261212')
    expect(taskDay(workspace({ path: '/work/20261206/task' }), at(12))).toBe('20261206')
    expect(taskDay(workspace({ path: '/work/20261205/task' }), at(12))).toBe('earlier')
    expect(taskDay(workspace({ path: '/work/20251107/task' }), at(12))).toBe('earlier')
  })

  it('keeps a path date that is ahead of the browser calendar', () => {
    const key = taskDay(workspace({ path: '/work/20261213/task' }), at(12))
    expect(key).toBe('20261213')
    expect(taskDayLabel('20261213', at(12), english)).toBe('Dec 13')
  })

  it.each([
    { instant: '2026-03-09T00:30:00-04:00', yesterday: '20260308', first: '20260303', earlier: '20260302' },
    { instant: '2026-11-01T23:30:00-05:00', yesterday: '20261031', first: '20261026', earlier: '20261025' },
  ])('uses calendar days across daylight-saving transitions near $instant', ({ instant, yesterday, first, earlier }) => {
    vi.stubEnv('TZ', 'America/New_York')
    const today = Date.parse(instant)
    expect(taskDay(workspace({ path: `/work/${first}/task` }), today)).toBe(first)
    expect(taskDay(workspace({ path: `/work/${earlier}/task` }), today)).toBe('earlier')
    expect(taskDayLabel(yesterday, today, english)).toBe('Yesterday')
  })
})

describe('task date labels', () => {
  it('uses the browser local date for today and crosses the year for yesterday', () => {
    vi.stubEnv('TZ', 'America/New_York')
    const today = Date.parse('2026-01-01T16:00:00.000Z')
    expect(todayKey(Date.parse('2026-01-01T04:30:00.000Z'))).toBe('20251231')
    expect(todayKey(today)).toBe('20260101')
    expect(taskDayLabel('20251231', today, english)).toBe('Yesterday')
  })

  it('uses the sidebar language without shifting the date in a time zone west of UTC', () => {
    vi.stubEnv('TZ', 'America/New_York')
    const labels = (key: string): [string, string] => [
      taskDayLabel(key, at(12), chinese), taskDayLabel(key, at(12), english),
    ]
    expect(labels('20261212')).toEqual(['今天', 'Today'])
    expect(labels('20261211')).toEqual(['昨天', 'Yesterday'])
    expect(labels('20261210')).toEqual(['12月10日', 'Dec 10'])
    expect(labels('earlier')).toEqual(['更早', 'Earlier'])
  })
})
