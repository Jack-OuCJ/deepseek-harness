// @vitest-environment jsdom
import { ReadableStream, type ReadableStreamDefaultController } from 'node:stream/web'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AuthorizationAnswer, AuthorizationFrame } from '@deepseek-ai/dsh-api-remotes/client'
import { CodexSignInField } from '../src/client/CodexSignInField.tsx'
import type { CodexAuthorizationControls } from '../src/client/codex-authorization.ts'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

function mount(status: CodexAuthorizationControls['status'] = { kind: 'ready', status: { configured: false, inFlight: false } }) {
  const channel = Promise.withResolvers<ReadableStreamDefaultController<AuthorizationFrame>>()
  const input = vi.fn<(answer: AuthorizationAnswer) => void>()
  const abort = vi.fn()
  const refresh = vi.fn(async () => {})
  const signOut = vi.fn(async () => true)
  const start = vi.fn((signal: AbortSignal) => {
    const stream = new ReadableStream<AuthorizationFrame>({
      start(controller) {
        channel.resolve(controller)
        signal.addEventListener('abort', () => { abort(); controller.close() }, { once: true })
      },
    })
    return { [Symbol.asyncIterator]: () => stream.values({ preventCancel: true }), send: input }
  })
  const controls = { status, start, refresh, signOut }
  const view = render(<CodexSignInField controls={controls} t={key => en[key]} />)
  return { ...view, start, signOut, refresh, input, abort, channel: channel.promise }
}

describe('Codex sign-in', () => {
  it('distinguishes unreadable status from a saved grant', async () => {
    const { start, refresh, unmount } = mount({ kind: 'unknown' })
    expect(screen.getByRole('status').textContent).toBe(en.codexStatusUnknown)
    expect(screen.queryByRole('button', { name: en.codexSignIn })).toBeNull()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en.retry })) })
    expect(start).not.toHaveBeenCalled()
    expect(refresh).toHaveBeenCalledOnce()
    unmount()
    mount({ kind: 'ready', status: { configured: true, inFlight: false } })
    expect(screen.getByRole('status').textContent).toBe(en.accountSignedIn)
    expect(screen.queryByRole('button', { name: en.codexSignIn })).toBeNull()
  })

  it('keeps the saved grant visible until the Host confirms sign-out', async () => {
    const { signOut, refresh } = mount({ kind: 'ready', status: { configured: true, inFlight: false } })
    const removal = Promise.withResolvers<boolean>()
    signOut.mockReturnValueOnce(removal.promise)
    fireEvent.click(screen.getByRole('button', { name: en.codexSignOut }))
    const pending = screen.getByRole<HTMLButtonElement>('button', { name: en.codexSigningOut })
    expect(pending.disabled).toBe(true)
    expect(screen.getByRole('status').textContent).toBe(en.accountSignedIn)
    expect(refresh).not.toHaveBeenCalled()

    await act(async () => { removal.resolve(false) })
    expect(refresh).toHaveBeenCalledOnce()
    expect(screen.getByRole('alert').textContent).toBe(en.codexSignOutFailed)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: en.codexSignOut }).disabled).toBe(false)
    expect(screen.queryByRole('button', { name: en.codexSignIn })).toBeNull()
  })

  it('drops withdrawn input and aborts its interaction when the editor closes', async () => {
    const { channel, abort, input, unmount } = mount()
    fireEvent.click(screen.getByRole('button', { name: en.codexSignIn }))
    const output = await channel
    await act(async () => { output.enqueue({ kind: 'prompt', prompt: 'text', sequence: 1, message: 'Paste the callback URL' }) })
    const field = screen.getByLabelText(en.codexAuthorizationCode)
    expect(field.getAttribute('type')).toBe('password')
    fireEvent.change(field, { target: { value: 'private-callback-code' } })
    await act(async () => { output.enqueue({ kind: 'withdrawn', sequence: 1 }) })
    expect(screen.queryByLabelText(en.codexAuthorizationCode)).toBeNull()
    expect(input).not.toHaveBeenCalled()
    await act(async () => { unmount() })
    expect(abort).toHaveBeenCalledOnce()
  })

  it('waits for cancellation to settle and never navigates to a non-HTTPS notice', async () => {
    const { channel, refresh, input } = mount()
    fireEvent.click(screen.getByRole('button', { name: en.codexSignIn }))
    const output = await channel
    await act(async () => { output.enqueue({ kind: 'notice', message: 'Provider notice', url: 'http://example.test' }) })
    expect(screen.queryByRole('link')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en.codexCancelSignIn }))
    expect(input).toHaveBeenCalledWith({ kind: 'cancel' })
    expect(refresh).not.toHaveBeenCalled()
    await act(async () => { output.enqueue({ kind: 'settled', status: 'cancelled' }); output.close() })
    expect(refresh).toHaveBeenCalledOnce()
    expect(screen.getByRole('button', { name: en.codexSignIn })).toBeTruthy()
  })
})
