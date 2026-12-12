/** Inline OAuth interaction for the Models page's Codex provider editor. */

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { AuthorizationFrame } from '@deepseek-ai/dsh-api-remotes/client'
import type { CodexAuthorizationControls, CodexSignIn } from './codex-authorization.ts'
import type { ModelsKey } from './locales.ts'
import styles from './ModelsSection.module.css'

type Prompt = Extract<AuthorizationFrame, { kind: 'prompt' }>

interface SignInProgress {
  notice?: string
  link?: string
  code?: string
  prompt?: Prompt
  cancelling?: true
}

interface ActiveSignIn {
  lifetime: AbortController
  stream?: CodexSignIn
  sequence?: number
}

function assertNever(_frame: never): never {
  throw new Error('Unknown authorization frame')
}

function httpsLink(url: string): boolean {
  if (!URL.canParse(url)) return false
  const parsed = new URL(url)
  return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === ''
}

function PromptInput({ prompt, t, answer }: {
  prompt: Prompt
  t: (key: ModelsKey) => string
  answer: (value: string) => void
}): ReactNode {
  const id = useId()
  const [value, setValue] = useState(prompt.prompt === 'select' ? prompt.options[0]?.id ?? '' : '')
  return (
    <form className={styles['field']} onSubmit={(event) => {
      event.preventDefault()
      if (value.trim() !== '') answer(value.trim())
    }}>
      {prompt.prompt === 'select' ? (
        <>
          <label htmlFor={id} className={styles['fieldLabel']}>{prompt.message}</label>
          <select id={id} className={`${styles['input']} ${styles['selectInput']}`} value={value}
            onChange={(event) => { setValue(event.currentTarget.value) }}>
            {prompt.options.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
          </select>
        </>
      ) : (
        <>
          <p id={`${id}-instructions`} className={styles['advancedHint']}>{prompt.message}</p>
          <label htmlFor={id} className={styles['fieldLabel']}>{t('codexAuthorizationCode')}</label>
          <input id={id} className={styles['input']} type="password" value={value}
            aria-describedby={`${id}-instructions`} placeholder={prompt.placeholder} autoComplete="off" spellCheck={false} maxLength={8192}
            onChange={(event) => { setValue(event.currentTarget.value) }} />
        </>
      )}
      <div className={styles['authorizationActions']}>
        <button type="submit" className={styles['secondaryButton']} disabled={value.trim() === ''}>
          {t('codexContinue')}
        </button>
      </div>
    </form>
  )
}

/**
 * Render the saved credential status or one interaction owned by this editor.
 * Closing the editor withdraws only its stream and drops pending answers.
 * @param props - redacted status, attempt actions and localized copy.
 * @returns the inline Codex authorization controls.
 */
export function CodexSignInField({ controls, t }: {
  controls: CodexAuthorizationControls
  t: (key: ModelsKey) => string
}): ReactNode {
  const [progress, setProgress] = useState<SignInProgress>()
  const [failed, setFailed] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const [signOutFailed, setSignOutFailed] = useState(false)
  const active = useRef<ActiveSignIn | undefined>(undefined)
  const status = controls.status
  const region = useRef<HTMLElement>(null)
  useEffect(() => () => { active.current?.lifetime.abort() }, [])

  const refresh = useCallback(async (): Promise<boolean> => {
    setRefreshing(true)
    try {
      await controls.refresh()
      return true
    } catch (_failure) {
      return false
    } finally {
      setRefreshing(false)
    }
  }, [controls])

  const signOut = async (): Promise<void> => {
    if (signingOut || refreshing) return
    region.current?.focus()
    setSigningOut(true)
    setFailed(false)
    setSignOutFailed(false)
    // A disconnected caller must re-read the grant before showing an outcome.
    const removed = await controls.signOut().catch(() => false)
    const refreshed = await refresh()
    setSignOutFailed(!removed || !refreshed)
    setSigningOut(false)
  }

  const refreshSignIn = useCallback(async (): Promise<void> => {
    if (!await refresh()) setFailed(true)
  }, [refresh])

  const signIn = async (): Promise<void> => {
    if (active.current !== undefined) return
    const attempt: ActiveSignIn = { lifetime: new AbortController() }
    active.current = attempt
    region.current?.focus()
    setFailed(false)
    setSignOutFailed(false)
    setProgress({})
    try {
      const handle = controls.start(attempt.lifetime.signal)
      attempt.stream = handle
      for await (const frame of handle) {
        if (attempt.lifetime.signal.aborted) return
        switch (frame.kind) {
          case 'notice':
            setProgress(previous => ({
              ...previous,
              notice: frame.message,
              ...frame.url !== undefined && httpsLink(frame.url) ? { link: frame.url } : {},
              ...frame.code === undefined ? {} : { code: frame.code },
            }))
            break
          case 'prompt':
            attempt.sequence = frame.sequence
            setProgress(previous => previous?.cancelling === true ? previous : ({ ...previous, prompt: frame }))
            break
          case 'withdrawn':
            if (attempt.sequence === frame.sequence) {
              delete attempt.sequence
              if (region.current?.contains(document.activeElement) === true) region.current.focus()
            }
            setProgress(previous => previous?.prompt?.sequence === frame.sequence ? withoutPrompt(previous) : previous)
            break
          case 'settled': return
          default: assertNever(frame)
        }
      }
      if (!attempt.lifetime.signal.aborted) setFailed(true)
    } catch (_failure) {
      // Remote or provider errors can carry authorization material. Only show the localized failure.
      if (!attempt.lifetime.signal.aborted) setFailed(true)
    } finally {
      active.current = undefined
      if (!attempt.lifetime.signal.aborted) finish()
    }
  }

  const finish = useCallback((): void => {
    if (region.current?.contains(document.activeElement) === true) region.current.focus()
    setProgress(undefined)
    void refreshSignIn()
  }, [refreshSignIn])

  const sendFailed = useCallback((attempt: ActiveSignIn): void => {
    attempt.lifetime.abort()
    setFailed(true)
    finish()
  }, [finish])

  const cancel = (): void => {
    const attempt = active.current
    if (attempt?.stream === undefined) return
    try {
      attempt.stream.send({ kind: 'cancel' })
      delete attempt.sequence
      region.current?.focus()
      setProgress({ cancelling: true })
    } catch (_failure) {
      sendFailed(attempt)
    }
  }

  const prompt = progress?.prompt
  const answer = useCallback((value: string): void => {
    if (prompt === undefined) return
    const attempt = active.current
    if (attempt?.stream === undefined || attempt.sequence !== prompt.sequence) return
    try {
      attempt.stream.send({ kind: 'answer', sequence: prompt.sequence, value })
      delete attempt.sequence
      region.current?.focus()
      setProgress(previous => previous === undefined ? undefined : withoutPrompt(previous))
    } catch (_failure) {
      sendFailed(attempt)
    }
  }, [prompt, sendFailed])

  const retry = status.kind === 'unknown' || (status.kind === 'ready' && status.status.inFlight)
  const action = retry ? refreshSignIn : signIn
  return (
    <section ref={region} tabIndex={-1} className={styles['field']} aria-label={t('codexSignInTitle')}>
      {progress === undefined && (
        <>
          {status.kind === 'unavailable' ? <p className={styles['notice']}>{t('codexSignInUnavailable')}</p> : null}
          {status.kind === 'unknown' ? <p className={styles['notice']} role="status">{t('codexStatusUnknown')}</p> : null}
          {status.kind === 'ready' && status.status.configured && (
            <div className={styles['authorizationActions']}>
              <p className={styles['savedNotice']} role="status">{t('accountSignedIn')}</p>
              <button type="button" className={styles['secondaryButton']}
                disabled={signingOut || refreshing || status.status.inFlight}
                onClick={() => { void signOut() }}>
                {t(signingOut ? 'codexSigningOut' : 'codexSignOut')}
              </button>
            </div>
          )}
          {status.kind === 'ready' && status.status.inFlight
            ? <p className={styles['notice']} role="status">{t('codexSignInBusy')}</p> : null}
          {failed ? <p className={styles['notice']} role="alert">{t('codexSignInFailed')}</p> : null}
          {signOutFailed && (status.kind !== 'ready' || status.status.configured)
            ? <p className={styles['notice']} role="alert">{t('codexSignOutFailed')}</p> : null}
          <div className={styles['authorizationActions']}>
            {(retry || (status.kind === 'ready' && !status.status.configured)) && (
              <button type="button" className={styles['secondaryButton']} disabled={signingOut || refreshing} onClick={() => { void action() }}>
                {t(retry ? 'retry' : 'codexSignIn')}
              </button>
            )}
          </div>
        </>
      )}
      {progress !== undefined && (
        <>
          <div className={styles['authorizationActions']}>
            <p className={styles['advancedHint']} role="status">
              {progress.link === undefined ? progress.notice ?? t('codexSigningIn') : t('codexOpenInBrowser')}
            </p>
            <button type="button" className={styles['secondaryButton']} disabled={progress.cancelling === true} onClick={cancel}>{t('codexCancelSignIn')}</button>
          </div>
          {progress.code === undefined ? null : <code className={styles['authorizationCode']}>{progress.code}</code>}
          {progress.link === undefined ? null : (
            <div className={styles['authorizationActions']}>
              <a className={styles['secondaryButton']} target="_blank" rel="noopener noreferrer" href={progress.link}>
                {t('codexOpenSignIn')}
              </a>
            </div>
          )}
          {prompt === undefined ? null : (
            <PromptInput key={prompt.sequence} prompt={prompt} t={t} answer={answer} />
          )}
        </>
      )}
    </section>
  )
}

function withoutPrompt({ prompt: _prompt, ...progress }: SignInProgress): SignInProgress {
  return progress
}
