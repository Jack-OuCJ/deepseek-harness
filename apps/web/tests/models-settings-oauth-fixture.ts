/** External ChatGPT OAuth replies for the real pi-ai flow in Models settings. */
import { Server } from 'node:http'
import { Server as NetServer } from 'node:net'
import { vi } from 'vitest'

const AUTH_ORIGIN = 'https://auth.openai.com'
export const CODEX_PAGE_PATTERN = `${AUTH_ORIGIN}/**`
export const CODEX_REJECTED_CODE = 'fixture-rejected-code'
export const CODEX_ACCEPTED_CODE = 'fixture-accepted-code'
export const CODEX_DEVICE_CODE = 'DSH-TEST-CODE'
export const CODEX_REFRESH_TOKEN = 'fixture-codex-refresh-token'
export const CODEX_ACCOUNT_ID = 'fixture-codex-account'
export const CODEX_ACCESS_TOKEN = `fixture.${Buffer.from(JSON.stringify({
  'https://api.openai.com/auth': { chatgpt_account_id: CODEX_ACCOUNT_ID },
})).toString('base64url')}.fixture-signature`

/**
 * Substitute the external OAuth replies and make the fixed-port callback unavailable.
 * The caller must dispose the fixture after the Host attempt settles.
 * @returns request observations, the successful response gate, and restoration.
 */
export function openCodexOAuthFixture() {
  const exchanges: URLSearchParams[] = []
  const devicePolls: string[] = []
  const releaseToken = Promise.withResolvers<undefined>()
  let consumedToken = false
  class TokenResponse extends Response {
    override async json(): Promise<unknown> {
      const result: unknown = await super.json()
      consumedToken = true
      return result
    }
  }

  const callback = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server, ...args: unknown[]) {
    // Force pi-ai's normal manual fallback without binding the real Codex CLI port.
    if (args[0] === 1455 && typeof args[1] === 'string' && typeof args[2] === 'function') {
      throw new Error('Fixture disables the Codex callback listener')
    }
    Reflect.apply(NetServer.prototype.listen.bind(this), undefined, args)
    return this
  })
  const fetchOriginal = globalThis.fetch
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const target = new URL(input instanceof Request ? input.url : String(input))
    if (target.origin !== AUTH_ORIGIN) return fetchOriginal(input, init)
    const request = new Request(input, init)
    if (request.method !== 'POST') throw new Error(`Unexpected fixture request: ${request.method} ${target.pathname}`)
    switch (target.pathname) {
      case '/oauth/token': {
        const body = new URLSearchParams(await request.text())
        exchanges.push(body)
        const code = body.get('code')
        if (code === CODEX_REJECTED_CODE) return new Response('fixture token diagnostic', { status: 400 })
        if (code !== CODEX_ACCEPTED_CODE || body.get('grant_type') !== 'authorization_code') {
          throw new Error('Unexpected fixture token exchange')
        }
        await releaseToken.promise
        return new TokenResponse(JSON.stringify({
          access_token: CODEX_ACCESS_TOKEN, refresh_token: CODEX_REFRESH_TOKEN, expires_in: 3600,
        }), { headers: { 'content-type': 'application/json' } })
      }
      case '/api/accounts/deviceauth/usercode':
        return Response.json({ device_auth_id: 'fixture-device', user_code: CODEX_DEVICE_CODE, interval: 1 })
      case '/api/accounts/deviceauth/token':
        devicePolls.push(await request.text())
        return new Response(null, { status: 403 })
      default:
        throw new Error(`Unexpected fixture request: ${request.method} ${target.pathname}`)
    }
  })

  return {
    exchanges,
    devicePolls,
    releaseToken: () => { releaseToken.resolve(undefined) },
    consumedToken: () => consumedToken,
    close() {
      releaseToken.resolve(undefined)
      fetch.mockRestore()
      callback.mockRestore()
    },
  }
}
