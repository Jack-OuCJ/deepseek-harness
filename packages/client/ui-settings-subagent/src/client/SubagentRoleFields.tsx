/** Staged role list and editor inside the shared Subagent settings form. */

import { type ChangeEvent, useCallback, useId, useRef, useState } from 'react'
import { Button, IconChevronDownOutlineRegular, Input, Menu, type MenuEntry, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { subagentModelKey } from './subagent-model-selection-card-controller.ts'
import {
  MAX_SUBAGENT_ROLES, roleHasErrors, type SubagentRoleActions, type SubagentRoleModelCandidate, type SubagentRoleRow,
} from './subagent-role-draft.ts'
import fieldCss from './SubagentDefaultModelField.module.css'
import css from './SubagentRoleFields.module.css'

type RoleFieldsProps = PropsLocale<'settings.subagent'> & {
  rows: readonly SubagentRoleRow[]
  models: readonly SubagentRoleModelCandidate[]
  disabled: boolean
  actions: SubagentRoleActions
}

/**
 * Render custom roles with one inline editor open at a time.
 * @param props - Staged role rows, verified model choices, and edit actions.
 * @returns The role list and add control.
 */
export function SubagentRoleFields({ t, rows, models, disabled, actions }: RoleFieldsProps) {
  const [expanded, setExpanded] = useState<number | undefined>()
  const add = useRef<HTMLButtonElement>(null)
  const hint = useRef<HTMLParagraphElement>(null)
  const addRole = useCallback((): void => {
    const key = actions.add()
    if (key !== undefined) setExpanded(key)
  }, [actions])
  const removeRole = useCallback((key: number): void => {
    (add.current?.disabled ? hint.current : add.current)?.focus()
    actions.remove(key)
    setExpanded(undefined)
  }, [actions])
  const modelItems: MenuEntry[] = [ { id: '', label: t('subagentDefaultModelInherit') } ]
  let lastProvider: string | undefined
  for (const model of models) {
    if (model.provider !== lastProvider) {
      modelItems.push({ type: 'label', id: `provider:${model.provider}`, text: model.providerName })
      lastProvider = model.provider
    }
    modelItems.push({ id: model.key, label: modelName(model) })
  }
  return (
    <div className={css.roles}>
      <p className={css.hint} ref={hint} tabIndex={-1}>{t('subagentRolesHint')}</p>
      {rows.length === 0
        ? <p className={css.hint}>{t('subagentRolesEmpty')}</p>
        : (
          <ul className={css.rows}>
            {rows.map(row => (
              <RoleRow key={row.key} t={t} row={row} models={models} modelItems={modelItems} disabled={disabled}
                actions={actions} expanded={expanded === row.key} onExpand={setExpanded} onRemove={removeRole} />
            ))}
          </ul>
        )}
      <div className={css.addRow}>
        <Button ref={add} variant="outline" size="sm" disabled={disabled || rows.length >= MAX_SUBAGENT_ROLES}
          onClick={addRole}>{t('subagentRoleAdd')}</Button>
        {rows.length >= MAX_SUBAGENT_ROLES ? <p className={css.hint}>{t('subagentRoleLimit')}</p> : null}
      </div>
    </div>
  )
}

function modelName(model: SubagentRoleModelCandidate): string {
  return `${model.modelName} · ${model.providerName}`
}

type RoleRowProps = Omit<RoleFieldsProps, 'rows'> & {
  row: SubagentRoleRow
  modelItems: readonly MenuEntry[]
  expanded: boolean
  onExpand: (key: number | undefined) => void
  onRemove: (key: number) => void
}

function RoleRow({ t, row, models, modelItems, disabled, actions, expanded, onExpand, onRemove }: RoleRowProps) {
  const id = useId()
  const { role, key, errors, bindingStatus } = row
  const toggleExpanded = useCallback((): void => { onExpand(expanded ? undefined : key) }, [expanded, key, onExpand])
  const remove = useCallback((): void => { onRemove(key) }, [key, onRemove])
  const toggleEnabled = useCallback((): void => { actions.toggle(key) }, [actions, key])
  const editId = useCallback((id: string): void => { actions.edit(key, { id }) }, [actions, key])
  const editDescription = useCallback((description: string): void => { actions.edit(key, { description }) }, [actions, key])
  const editInstructions = useCallback((instructions: string): void => { actions.edit(key, { instructions }) }, [actions, key])
  const selectModel = useCallback((value: string): void => { actions.selectModel(key, value || undefined) }, [actions, key])
  const selectEffort = useCallback((value: string): void => { actions.selectEffort(key, value || undefined) }, [actions, key])
  const selectPermission = useCallback((value: string): void => {
    actions.edit(key, { permission: value === 'read-only' ? 'read-only' : 'inherit' })
  }, [actions, key])
  const modelKey = role.model === undefined ? '' : subagentModelKey(role.model)
  const model = models.find(candidate => candidate.key === modelKey)
  const effort = role.model?.reasoningEffort ?? ''
  let binding: string
  if (model !== undefined) binding = modelName(model)
  else if (role.model !== undefined) binding = `${role.model.provider}/${role.model.model}`
  else binding = t('subagentDefaultModelInherit')
  const permission = role.permission === 'inherit' ? t('subagentRolePermissionInherit') : t('subagentRolePermissionReadOnly')
  const effortDefault = t('subagentRoleEffortDefault')
  const effortOptions = model?.efforts ?? []
  let status: string | undefined
  if (bindingStatus === 'unavailable') status = t('subagentRoleBindingUnavailable')
  if (bindingStatus === 'unverified') status = t('subagentRoleBindingUnverified')
  return (
    <li className={css.row}>
      <div className={css.rowHead}>
        <Button className={css.expand} size="sm" aria-expanded={expanded} aria-controls={`${id}-fields`} onClick={toggleExpanded}>
          <IconChevronDownOutlineRegular size={12} className={css.disclosure} aria-hidden="true" />
          <span className={css.roleName}>{role.id || t('subagentRoleUntitled')}</span>
        </Button>
        <Switch checked={role.enabled} label={t('subagentRoleEnable')} disabled={disabled}
          describedBy={`${id}-name`} onChange={toggleEnabled} />
      </div>
      <span id={`${id}-name`} className={fieldCss.srOnly}>{role.id || t('subagentRoleUntitled')}</span>
      {!expanded && role.description ? <p className={css.preview}>{role.description}</p> : null}
      {!expanded && roleHasErrors(errors) ? <p className={css.invalid}>{t('subagentRoleInvalid')}</p> : null}
      {status !== undefined ? <p className={css.hint} id={`${id}-binding-status`} role="status">{status}</p> : null}
      <div id={`${id}-fields`} hidden={!expanded}>
        {expanded && (
          <div className={css.editor}>
            <RoleTextField label={t('subagentRoleId')} value={role.id} disabled={disabled} maxLength={32} autoFocus={!role.id}
              message={errors.id === 'duplicate' ? t('subagentRoleIdDuplicate') : t('subagentRoleIdFormat')}
              invalid={errors.id !== undefined} onChange={editId} />
            <RoleTextField label={t('subagentRoleDescription')} value={role.description} disabled={disabled} maxLength={512} rows={2}
              message={t('subagentRoleDescriptionInvalid')} invalid={errors.description}
              onChange={editDescription} />
            <RoleTextField label={t('subagentRoleInstructions')} value={role.instructions} disabled={disabled} maxLength={16000} rows={4}
              message={t('subagentRoleInstructionsInvalid')} invalid={errors.instructions}
              onChange={editInstructions} />
            <div className={css.choices}>
              <RoleChoice label={t('subagentRoleModel')} value={binding} selected={modelKey} items={modelItems} disabled={disabled}
                describedBy={status === undefined ? undefined : `${id}-binding-status`}
                onSelect={selectModel} />
              {role.model !== undefined && (
                <RoleChoice label={t('subagentRoleEffort')} value={effort === '' ? effortDefault : effortOptions.find(option => option.id === effort)?.name ?? effort}
                  selected={effort} disabled={disabled || model === undefined || (effort === '' && effortOptions.length === 0)}
                  items={[{ id: '', label: effortDefault }, ...effortOptions.map(option => ({ id: option.id, label: option.name }))]}
                  onSelect={selectEffort} />
              )}
            </div>
            <div className={css.field}>
              <RoleChoice label={t('subagentRolePermission')} value={permission} selected={role.permission} disabled={disabled}
                describedBy={`${id}-permission-hint`} items={[
                  { id: 'inherit', label: t('subagentRolePermissionInherit') },
                  { id: 'read-only', label: t('subagentRolePermissionReadOnly') },
                ]} onSelect={selectPermission} />
              <p className={css.hint} id={`${id}-permission-hint`}>{t('subagentRoleReadOnlyHint')}</p>
            </div>
            <Button className={css.remove} size="sm" disabled={disabled} onClick={remove}>{t('subagentRoleRemove')}</Button>
          </div>
        )}
      </div>
    </li>
  )
}

function RoleTextField({ label, value, disabled, maxLength, rows, message, invalid, autoFocus, onChange }: {
  label: string
  value: string
  disabled: boolean
  maxLength: number
  rows?: number
  message: string
  invalid: boolean
  autoFocus?: boolean
  onChange: (value: string) => void
}) {
  const id = useId()
  const change = useCallback((event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>): void => {
    onChange(event.target.value)
  }, [onChange])
  const props = { id, value, maxLength, disabled, required: true, onChange: change, 'aria-invalid': invalid, 'aria-describedby': `${id}-message` }
  return (
    <div className={css.field}>
      <label htmlFor={id}>{label}</label>
      {rows === undefined
        ? <Input {...props} autoFocus={autoFocus} autoComplete="off" spellCheck={false} />
        : <textarea className={css.textarea} {...props} rows={rows} />}
      <p className={invalid ? css.invalid : css.hint} id={`${id}-message`}>{message}</p>
    </div>
  )
}

function RoleChoice({ label, value, selected, items, disabled, describedBy, onSelect }: {
  label: string
  value: string
  selected: string
  items: readonly MenuEntry[]
  disabled: boolean
  describedBy?: string | undefined
  onSelect: (key: string) => void
}) {
  const id = useId()
  const [open, setOpen] = useState(false)
  if (disabled && open) setOpen(false)
  const closeMenu = useCallback((): void => { setOpen(false) }, [])
  const select = useCallback((key: string): void => {
    setOpen(false)
    if (key !== selected) onSelect(key)
  }, [onSelect, selected])
  return (
    <div className={css.field}>
      <label id={`${id}-label`} htmlFor={id}>{label}</label>
      <Menu className={css.choiceAnchor} portal align="start" autoFocus minWidthFromAnchor maxVisibleRows={10}
        open={open} items={items} selectedId={selected}
        onClose={closeMenu} onSelect={select}
        anchor={(
          <button type="button" id={id} className={fieldCss.select} data-fill="" disabled={disabled}
            aria-haspopup="menu" aria-expanded={open} aria-labelledby={`${id}-label ${id}-value`} aria-describedby={describedBy}
            onClick={() => { setOpen(!open) }}>
            <span id={`${id}-value`} className={fieldCss.value}>{value}</span>
            <IconChevronDownOutlineRegular size={12} className={fieldCss.chevron} aria-hidden="true" />
          </button>
        )} />
    </div>
  )
}
