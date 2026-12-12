/** Session speed controls shared by model-menu appearances and the composer footer. */

import type { KeyboardEvent } from 'react'
import clsx from 'clsx'
import type { ModelCatalogModel } from '@deepseek-ai/dsh-api-settings-controller/types'
import {
  IconCheckOutlineRegular, IconChevronRightOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ModelDirectoryState } from './directory.ts'
import type { ModelSelectInjected } from './slots.ts'
import css from './ModelSelect.module.css'

type Speed = NonNullable<ModelCatalogModel['speeds']>[number]

/** Registration key shared by the Speed summary and its pane. */
export const SPEED_PANE = 'model-speed'

/** Catalog and current route source bound by the slot renderer. */
export interface SpeedDirectoryInjected {
  hooks: { modelSpeedDirectory: SnapshotStore<ModelDirectoryState> }
  speedSelectable: boolean
}

/** Session eligibility for editing and the directory's selection action. */
export interface SpeedPaneInjected extends SpeedDirectoryInjected {
  select: ModelSelectInjected['select']
}

type SpeedProps<K extends 'conversation.input.model.options' | 'conversation.input.model.pane' | 'conversation.input.right'> =
  PropsRuntime<K> & PropsLocale<'model'> & InjectFace<SpeedDirectoryInjected>

function modelSpeeds({ current, groups }: ModelDirectoryState) {
  return current === null ? undefined : groups
    .find(group => group.id === current.provider)?.models.find(model => model.id === current.model)?.speeds
}

function useSpeed({ useModelSpeedDirectory, useProjection, speedSelectable }: SpeedProps<'conversation.input.right'>) {
  const preference = useProjection('modelSelection', projection => projection === undefined ? null : projection.speed)
  return useModelSpeedDirectory((state): Speed | undefined => {
    if (!speedSelectable || preference === null) return undefined
    const speeds = modelSpeeds(state)
    if (speeds === undefined) return undefined
    return preference !== undefined && speeds.includes(preference) ? preference : 'standard'
  })
}

/**
 * Open the selected model's speed settings through the generic pane bridge.
 * @param props - Session model directory, menu controls, and localized text.
 * @returns the menu row when the current model supports an accelerated tier.
 */
export function ModelSpeedOption(props: SpeedProps<'conversation.input.model.options'>) {
  const effective = useSpeed(props)
  const { t, locked, openPane } = props
  if (effective === undefined) return null
  return (
    <button type="button" role="menuitem" className={css.cell} data-model-menu-pane={SPEED_PANE}
      aria-label={t('speed.aria', { speed: t(`speed.${effective}`) })}
      disabled={locked} onClick={() => { openPane({ key: SPEED_PANE, title: t('menu.speed') }) }}>
      <span className={css.cellLabel}>{t('menu.speed')}</span>
      <span className={css.cellValue}>{t(`speed.${effective}`)}</span>
      <IconChevronRightOutlineRegular className={css.cellChevron} />
    </button>
  )
}

function focusSpeed(event: KeyboardEvent<HTMLDivElement>): void {
  if (event.nativeEvent.isComposing || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return
  const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
  const index = rows.findIndex(row => row === event.target)
  if (index === -1) return
  event.preventDefault()
  event.stopPropagation()
  const direction = event.key === 'ArrowDown' ? 1 : -1
  rows[(index + direction + rows.length) % rows.length]?.focus()
}

/**
 * Show the catalog's speed choices and save explicit user selections.
 * @param props - Session model directory, menu controls, selection action, and locale.
 * @returns the list of tiers for the current model.
 */
export function ModelSpeedPane(props: SpeedProps<'conversation.input.model.pane'> & Pick<SpeedPaneInjected, 'select'>) {
  const { locked, reportFailure, select, t, useModelSpeedDirectory } = props
  const effective = useSpeed(props)
  const speeds = useModelSpeedDirectory(modelSpeeds)
  const current = useModelSpeedDirectory(state => state.current)
  const pending = useModelSpeedDirectory(state => state.pending !== null)
  if (effective === undefined || current === null || speeds === undefined) return null
  const disabled = locked || pending
  const choose = (speed: Speed): void => {
    if (disabled) return
    void select({ ...current, speed }).then((result) => {
      if (result?.ok !== false) return
      const { code, message } = result.error
      switch (code) {
        case 'session/writer-held':
          reportFailure(t('error.sessionInUse'))
          break
        case 'model-selection/stale-model':
          reportFailure(t('error.speedStale'))
          break
        case 'model-selection/unsupported-speed':
          reportFailure(t('error.speedUnsupported'))
          break
        default: reportFailure(t('error.action', { message: `${code}: ${message}` }))
      }
    }, (error: unknown) => {
      reportFailure(t('error.action', { message: error instanceof Error ? error.message : String(error) }))
    })
  }
  return (
    <div onKeyDown={focusSpeed}>
      {speeds.map((speed) => {
        const selected = speed === effective
        return (
          <button type="button" aria-pressed={selected} autoFocus={selected} tabIndex={selected ? 0 : -1}
            className={clsx(css.option, selected && css.selected)}
            aria-disabled={disabled || undefined} key={speed} onClick={() => { choose(speed) }}>
            <span className={css.optionCopy}>
              <span className={css.modelName}>{t(`speed.${speed}`)}</span>
            </span>
            <span className={css.check}>{selected ? <IconCheckOutlineRegular /> : null}</span>
          </button>
        )
      })}
    </div>
  )
}

/**
 * Show one or two bolts before the model selector, including when a theme replaces the selector.
 * @param props - Session model directory, saved projection, and locale.
 * @returns the effective accelerated speed status; Standard leaves the slot empty.
 */
export function ModelSpeedIndicator(props: SpeedProps<'conversation.input.right'>) {
  const effective = useSpeed(props)
  if (effective === undefined || effective === 'standard') return null
  const label = props.t('speed.aria', { speed: props.t(`speed.${effective}`) })
  return (
    <span className={css.speedStatus} role="status" aria-label={label} aria-atomic="true" data-model-speed={effective}>
      <span className={css.speedStatusLabel}>{label}</span>
      <span aria-hidden="true">{'\u26a1\ufe0e'}</span>
      {effective === 'ultrafast' ? <span aria-hidden="true">{'\u26a1\ufe0e'}</span> : null}
    </span>
  )
}
