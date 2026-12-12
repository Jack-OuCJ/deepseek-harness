/** Bidirectional interaction for one Remote authorization invocation. */

import { ReadableStream, type ReadableStreamDefaultController } from 'node:stream/web'
import type { AuthorizationInteraction, AuthorizationOutcome, AuthorizationPrompt } from '@deepseek-ai/dsh-authorization'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import type { AuthorizationFrame } from './types.ts'

// A pasted redirect URL or secret must fit inside the stream's receive budget with room for framing.
const MAX_MANUAL_ANSWER_BYTES = 8 * 1024
const MAX_QUEUED_FRAME_BYTES = 64 * 1024
const MAX_PENDING_PROMPTS = 16
const TERMINAL_FRAME_BYTES = frameBytes({ kind: 'settled', status: 'authorized' })

const answerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('answer'), sequence: z.int().positive(), value: z.string() }),
  z.object({ kind: z.literal('cancel') }),
])

type PromptFrame = Extract<AuthorizationFrame, { kind: 'prompt' }>

interface PendingPrompt {
  readonly frame: PromptFrame
  readonly answer: (value: string) => void
  readonly withdraw: () => void
}

/**
 * Keep prompts, answers, and the cancellation handle private to one stream.
 * @param uplink - this invocation's input; returning its iterator interrupts a pending read.
 * @param controller - withdraws this invocation only, for failure or unfinished consumption.
 * @param signal - combined cancellation for the attempt, including the controller's signal.
 * @param begin - start the flow; all errors it throws must already be safe to send to the caller.
 * @returns frames and completion of attempt settlement and input cleanup, independently of downlink consumption.
 */
export function relayAuthorization(
  uplink: AsyncIterable<unknown>, controller: AbortController, signal: AbortSignal,
  begin: (interaction: AuthorizationInteraction) => Promise<AuthorizationOutcome>,
): { readonly frames: AsyncIterable<AuthorizationFrame>; readonly done: Promise<void> } {
  const done = Promise.withResolvers<void>()
  const frames = new ReadableStream<AuthorizationFrame>({
    start(output) {
      // Returning the attempt as start()'s result would hold the downlink open until the attempt settled.
      void run(output).then(done.resolve, (cause: unknown) => {
        output.error(new RemoteError('authorization/failed', 'Sign-in interaction did not complete', {}, { cause }))
        done.resolve()
      })
    },
  }, { highWaterMark: MAX_QUEUED_FRAME_BYTES, size: frameBytes })
  return { frames: frames.values({ preventCancel: true }), done: done.promise }

  async function run(output: ReadableStreamDefaultController<AuthorizationFrame>): Promise<void> {
    const answers = uplink[Symbol.asyncIterator]()
    const pending = new Map<number, PendingPrompt>()
    let sequence = 0
    let finished = false
    let answersEnded = false
    let failure: unknown

    function isOpen(): boolean {
      return !finished && !signal.aborted
    }

    function fail(error: RemoteError): void {
      failure ??= error
      controller.abort()
    }

    function emit(frame: AuthorizationFrame): void {
      if (!isOpen()) return
      // An already committed attempt must still be able to report its outcome.
      if (Number(output.desiredSize) < frameBytes(frame) + TERMINAL_FRAME_BYTES) {
        fail(new RemoteError('authorization/failed', 'Sign-in interaction exceeded its limits', {}))
        return
      }
      output.enqueue(frame)
    }

    function ask(prompt: AuthorizationPrompt): Promise<string> {
      const withdrawal = prompt.signal === undefined ? signal : AbortSignal.any([prompt.signal, signal])
      if (finished || withdrawal.aborted) return Promise.reject(withdrawn())
      if (answersEnded) {
        controller.abort()
        return Promise.reject(withdrawn())
      }
      if (pending.size >= MAX_PENDING_PROMPTS) {
        fail(new RemoteError('authorization/failed', 'Sign-in interaction exceeded its limits', {}))
        return Promise.reject(withdrawn())
      }
      const frame = projectPrompt(prompt, ++sequence)
      const response = Promise.withResolvers<string>()
      const onWithdrawal = (): void => {
        release()
        response.reject(withdrawn())
        emit({ kind: 'withdrawn', sequence: frame.sequence })
      }
      const release = (): void => {
        pending.delete(frame.sequence)
        withdrawal.removeEventListener('abort', onWithdrawal)
      }
      pending.set(frame.sequence, {
        frame,
        answer(value) { release(); response.resolve(value) },
        withdraw: onWithdrawal,
      })
      withdrawal.addEventListener('abort', onWithdrawal, { once: true })
      emit(frame)
      return response.promise
    }

    async function receive(): Promise<void> {
      try {
        while (isOpen()) {
          const item = await answers.next()
          if (!isOpen()) return
          if (item.done === true) {
            answersEnded = true
            if (pending.size > 0) controller.abort()
            return
          }
          const parsed = answerSchema.safeParse(item.value)
          if (!parsed.success) {
            fail(invalidAnswer())
            return
          }
          const input = parsed.data
          if (input.kind === 'cancel') {
            controller.abort()
            return
          }
          const prompt = pending.get(input.sequence)
          if (prompt === undefined || !accepts(prompt.frame, input.value)) {
            fail(invalidAnswer())
            return
          }
          prompt.answer(input.value)
        }
      } catch (cause) {
        if (isOpen()) {
          fail(new RemoteError('authorization/failed', 'Could not receive the sign-in answer', {}, { cause }))
        }
      }
    }

    const receiving = receive()
    let outcome: AuthorizationOutcome | undefined
    try {
      outcome = await begin({
        notify: ({ message, url, code }) => {
          emit({ kind: 'notice', message, ...url === undefined ? {} : { url }, ...code === undefined ? {} : { code } })
        },
        prompt: ask,
      })
    } catch (error) {
      failure ??= error
    } finally {
      finished = true
      for (const prompt of pending.values()) prompt.withdraw()
      await answers.return?.()
      await receiving
    }

    if (outcome !== undefined && failure === undefined) {
      output.enqueue({ kind: 'settled', status: outcome.status })
      output.close()
    } else {
      output.error(failure)
    }
  }
}

function frameBytes(frame: AuthorizationFrame): number {
  return Buffer.byteLength(JSON.stringify(frame))
}

function projectPrompt(prompt: AuthorizationPrompt, sequence: number): PromptFrame {
  const common = { kind: 'prompt', sequence, message: prompt.message } as const
  if (prompt.kind === 'select') {
    return { ...common, prompt: 'select', options: prompt.options.map(({ id, label }) => ({ id, label })) }
  }
  return { ...common, prompt: prompt.kind, ...prompt.placeholder === undefined ? {} : { placeholder: prompt.placeholder } }
}

function accepts(prompt: PromptFrame, value: string): boolean {
  if (prompt.prompt === 'select') return prompt.options.some(option => option.id === value)
  return value.length > 0 && Buffer.byteLength(value) <= MAX_MANUAL_ANSWER_BYTES
}

function invalidAnswer(): RemoteError<'authorization/invalid-answer'> {
  return new RemoteError('authorization/invalid-answer', 'Answer does not match an outstanding sign-in prompt', {})
}

function withdrawn(): DOMException {
  // A provider can withdraw one prompt without the human declining the attempt.
  return new DOMException('Sign-in prompt withdrawn', 'AbortError')
}
