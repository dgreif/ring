import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { InvalidAuthResponseError, RingRestClient } from '../rest-client.ts'
import { clearTimeouts, getHardwareId, toBase64 } from '../util.ts'
import { firstValueFrom } from 'rxjs'
import { setTimeout as wait } from 'node:timers/promises'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'

// rest-client uses undici's fetch (paired with undici Agent). MSW only
// intercepts global fetch, so route undici.fetch through globalThis.fetch
// in tests. Drop `dispatcher` — Node's global fetch rejects an undici@8 Agent.
vi.mock('undici', async (importOriginal) => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports -- vitest importOriginal typing
  const undici = await importOriginal<typeof import('undici')>()
  return {
    ...undici,
    fetch: (input: RequestInfo | URL, init?: RequestInit) => {
      const rest = { ...(init as RequestInit & { dispatcher?: unknown }) }
      delete rest.dispatcher
      return globalThis.fetch(input, rest)
    },
  }
})

vi.mock(import('node:timers/promises'), { spy: true })

let sessionCreatedCount = 0,
  client: RingRestClient
const email = 'some@one.com',
  password = 'abc123!',
  phone = '+1xxxxxxxx89',
  twoFactorAuthCode = '123456',
  hardwareIdPromise = getHardwareId(),
  accessToken = 'ey__accees_token',
  secondAccessToken = 'ey__second_accees_token',
  refreshToken = 'ey__refresh_token',
  secondRefreshToken = 'ey__second_refresh_token',
  thirdRefreshToken = 'ey__third_refresh_token',
  server = setupServer(
    http.post(
      'https://oauth.ring.com/oauth/token',
      async ({ request: req }) => {
        const body: any = await req.json()

        if (
          req.headers.get('2fa-support') !== 'true' ||
          req.headers.get('User-Agent') !== 'android:com.ringapp' ||
          req.headers.get('hardware_id') !== (await hardwareIdPromise)
        ) {
          return HttpResponse.json(
            {
              code: 1,
              error:
                'Invalid auth headers: ' + JSON.stringify(req.headers, null, 2),
            },
            { status: 400 },
          )
        }

        if (body.grant_type === 'refresh_token') {
          if (body.refresh_token === refreshToken) {
            // Valid refresh token
            return HttpResponse.json(
              {
                access_token: accessToken,
                expires_in: 3600,
                refresh_token: secondRefreshToken,
                scope: 'client',
                token_type: 'Bearer',
              },
              { status: 200 },
            )
          }

          if (body.refresh_token === secondRefreshToken) {
            // Valid refresh token
            return HttpResponse.json(
              {
                access_token: secondAccessToken,
                expires_in: 3600,
                refresh_token: thirdRefreshToken,
                scope: 'client',
                token_type: 'Bearer',
              },
              { status: 200 },
            )
          }

          // Invalid refresh token
          return HttpResponse.json(
            {
              error: 'invalid_grant',
              error_description: 'token is invalid or does not exists',
            },
            { status: 401 },
          )
        }

        if (
          body.grant_type !== 'password' ||
          body.client_id !== 'ring_official_android' ||
          body.scope !== 'client'
        ) {
          return HttpResponse.json(
            {
              code: 1,
              error: 'Invalid auth request: ' + JSON.stringify(body),
            },
            { status: 400 },
          )
        }

        if (body.username !== email || body.password !== password) {
          // Wrong username or password
          return HttpResponse.json(
            {
              error: 'access_denied',
              error_description: 'invalid user credentials',
            },
            { status: 401 },
          )
        }

        if (
          req.headers.get('2fa-code') &&
          req.headers.get('2fa-code') !== twoFactorAuthCode
        ) {
          // Wrong 2fa code
          return HttpResponse.json(
            {
              err_msg: 'bad request response from dependency service',
              error: 'Verification Code is invalid or expired',
            },
            { status: 400 },
          )
        }

        if (req.headers.get('2fa-code') === twoFactorAuthCode) {
          // Successfull login with correct 2fa code
          return HttpResponse.json({
            access_token: accessToken,
            expires_in: 3600,
            refresh_token: refreshToken,
            scope: 'client',
            token_type: 'Bearer',
            responseTimestamp: Date.now(),
          })
        }

        // 2fa code not provided, so return the 2fa prompt
        return HttpResponse.json(
          {
            next_time_in_secs: 60,
            phone,
            tsv_state: 'sms',
          },
          { status: 412 },
        )
      },
    ),
    http.post(
      'https://api.ring.com/clients_api/session',
      async ({ request: req }) => {
        const authHeader = req.headers.get('Authorization')

        if (
          authHeader !== `Bearer ${accessToken}` &&
          authHeader !== `Bearer ${secondAccessToken}`
        ) {
          // Invalid access token used
          return HttpResponse.json({}, { status: 401 })
        }

        const body: any = await req.json()
        if (
          body.device.hardware_id !== (await getHardwareId()) ||
          body.device.metadata.api_version !== 11 ||
          body.device.metadata.device_model !== 'ring-client-api' ||
          body.device.os !== 'android'
        ) {
          return HttpResponse.text(
            'Bad session request: ' + JSON.stringify(body, null, 2),
            { status: 400 },
          )
        }

        // Fake a response from the session endpoint, incrementing the sessionCreatedCount
        sessionCreatedCount++
        return HttpResponse.json({
          profile: {
            id: 1234,
          },
        })
      },
    ),
  )

async function wrapRefreshToken(rt: string) {
  return toBase64(
    JSON.stringify({
      rt,
      hid: await hardwareIdPromise,
    }),
  )
}

beforeEach(() => {
  sessionCreatedCount = 0
})

beforeAll(() => {
  // Establish requests interception layer before all tests.
  server.listen()
})

afterAll(() => {
  // Clean up after all tests are done, preventing this
  // interception layer from affecting irrelevant tests.
  server.close()
})

afterEach(() => {
  server.resetHandlers()
  client.clearTimeouts()
  clearTimeouts()
})

describe('getAuth', () => {
  it('should throw and set the 2fa prompt', async () => {
    client = new RingRestClient({
      password,
      email,
    })

    await expect(() => client.getAuth()).rejects.toThrow(
      'Your Ring account is configured to use 2-factor authentication (2fa).  See https://github.com/dgreif/ring/wiki/Refresh-Tokens for details.',
    )

    expect(client.promptFor2fa).toEqual(
      `Please enter the code sent to ${phone} via sms`,
    )
    expect(client.using2fa).toEqual(true)
  })

  it('should accept a 2fa code', async () => {
    client = new RingRestClient({
      password,
      email,
    })

    // ignore the first reject, it's tested above
    await expect(() => client.getAuth()).rejects.toThrow()

    // call getAuth again with the 2fa code, which should succeed
    const auth = await client.getAuth(twoFactorAuthCode)
    expect(auth).toMatchObject({
      access_token: accessToken,
      refresh_token: await wrapRefreshToken(refreshToken),
    })
    expect(client.refreshToken).toEqual(await wrapRefreshToken(refreshToken))
  })

  it('should handle invalid credentials', async () => {
    client = new RingRestClient({
      password: 'incorrect password',
      email,
    })

    await expect(() => client.getAuth()).rejects.toThrow(
      'Failed to fetch oauth token from Ring. Verify that your email and password are correct. (error: access_denied)',
    )
  })

  it('should handle a non-json error response', async () => {
    server.use(
      http.post('https://oauth.ring.com/oauth/token', () =>
        HttpResponse.text(
          '<html><head><title>406 Not Acceptable</title></head></html>',
          { status: 406 },
        ),
      ),
    )
    client = new RingRestClient({
      password,
      email,
    })

    await expect(() => client.getAuth()).rejects.toThrow(
      'Failed to fetch oauth token from Ring. Verify that your email and password are correct. (error: HTTP 406)',
    )
  })

  it('should handle invalid 2fa code', async () => {
    client = new RingRestClient({
      password,
      email,
    })

    // ignore the first reject, it's it('ove
    await expect(() => client.getAuth()).rejects.toThrow()

    // call getAuth again with an invalid 2fa code, which should fail
    await expect(() => client.getAuth('invalid 2fa code')).rejects.toThrow(
      'Verification Code is invalid or expired',
    )
    expect(client.promptFor2fa).toEqual(
      'Invalid 2fa code entered.  Please try again.',
    )
  })

  it('should establish a valid auth token with a valid refresh token', async () => {
    client = new RingRestClient({
      refreshToken,
    })

    expect(await client.getCurrentAuth()).toMatchObject({
      access_token: accessToken,
      refresh_token: await wrapRefreshToken(secondRefreshToken),
    })
    expect(client.refreshToken).toEqual(
      await wrapRefreshToken(secondRefreshToken),
    )
  })

  it('should emit an event when a new refresh token is created', async () => {
    client = new RingRestClient({
      refreshToken,
    })
    const refreshedPromise = firstValueFrom(client.onRefreshTokenUpdated),
      auth = await client.getAuth()
    expect(auth).toMatchObject({
      access_token: accessToken,
      refresh_token: await wrapRefreshToken(secondRefreshToken),
    })
    expect(await refreshedPromise).toEqual({
      oldRefreshToken: refreshToken,
      newRefreshToken: await wrapRefreshToken(secondRefreshToken),
    })
  })

  it.each([
    [
      'an undecodable body',
      () => HttpResponse.text('\x1f\x8b\x08\x00 not json', { status: 200 }),
    ],
    [
      'a body without refresh_token',
      () => HttpResponse.json({ access_token: accessToken, expires_in: 3600 }),
    ],
  ])(
    'should keep the existing refresh token when Ring returns %s',
    async (_, resolver) => {
      server.use(http.post('https://oauth.ring.com/oauth/token', resolver))
      const wrappedRefreshToken = await wrapRefreshToken(refreshToken),
        updates: unknown[] = []
      client = new RingRestClient({ refreshToken: wrappedRefreshToken })
      client.onRefreshTokenUpdated.subscribe((update) => updates.push(update))

      await expect(() => client.getAuth()).rejects.toThrow(
        InvalidAuthResponseError,
      )
      expect(client.refreshToken).toEqual(wrappedRefreshToken)
      expect(updates).toEqual([])

      // recovers with the same token once Ring responds normally
      server.resetHandlers()
      expect(await client.getAuth()).toMatchObject({
        access_token: accessToken,
        refresh_token: await wrapRefreshToken(secondRefreshToken),
      })
    },
  )
})

describe('fetch', () => {
  let invalidateFirstAccessToken = false

  beforeEach(() => {
    invalidateFirstAccessToken = false
    server.use(
      http.get(
        'https://api.ring.com/clients_api/some_endpoint',
        ({ request: req }) => {
          const authHeader = req.headers.get('Authorization')
          if (
            invalidateFirstAccessToken &&
            authHeader === `Bearer ${accessToken}`
          ) {
            // Original access token used, but no longer valid
            return HttpResponse.json({}, { status: 401 })
          }

          if (
            authHeader !== `Bearer ${accessToken}` &&
            authHeader !== `Bearer ${secondAccessToken}`
          ) {
            // Invalid access token used
            return HttpResponse.json({}, { status: 401 })
          }

          if (sessionCreatedCount === 0) {
            // Session not created yet
            return HttpResponse.json(
              {
                error:
                  'Session not found for ' + req.headers.get('hardware_id'),
              },
              { status: 404 },
            )
          }

          return HttpResponse.json([])
        },
      ),
    )
  })

  it('should include the auth token as a header', async () => {
    client = new RingRestClient({
      refreshToken,
    })
    const response = await client.request({
      url: 'https://api.ring.com/clients_api/some_endpoint',
    })

    expect(response).toEqual([])
  })

  it('should fetch a new auth token if the first is no longer valid', async () => {
    client = new RingRestClient({
      refreshToken,
    })

    invalidateFirstAccessToken = true
    const response = await client.request({
      url: 'https://api.ring.com/clients_api/some_endpoint',
    })

    expect(response).toEqual([])
  })
})

describe('request cancellation', () => {
  const url = 'https://api.ring.com/commands/v1/devices/123/device_rpc'
  let controller: AbortController

  beforeEach(() => {
    client = new RingRestClient({ refreshToken })
    controller = new AbortController()
    vi.mocked(wait).mockClear()
  })

  it('cancels the command while leaving shared authentication available', async () => {
    let respond!: () => void
    const auth = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            respond = () =>
              resolve(
                HttpResponse.json({
                  access_token: accessToken,
                  refresh_token: secondRefreshToken,
                }),
              )
          }),
      ),
      dispatch = vi.fn(() => HttpResponse.json({}))
    server.use(
      http.post('https://oauth.ring.com/oauth/token', auth),
      http.put(url, dispatch),
    )

    const request = client.request({
        method: 'PUT',
        url,
        signal: controller.signal,
      }),
      failure = expect(request).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(auth).toHaveBeenCalledOnce())
    controller.abort()
    await failure
    expect(dispatch).not.toHaveBeenCalled()

    respond()
    await client.request({ method: 'PUT', url })
    expect(auth).toHaveBeenCalledOnce()
    expect(dispatch).toHaveBeenCalledOnce()
  })

  it('passes cancellation to the in-flight fetch', async () => {
    const onAbort = vi.fn(),
      dispatch = vi.fn(
        ({ request }: { request: Request }) =>
          new Promise<Response>((resolve) => {
            request.signal.addEventListener(
              'abort',
              () => {
                onAbort()
                resolve(HttpResponse.json({}))
              },
              { once: true },
            )
          }),
      )
    server.use(http.put(url, dispatch))

    const request = client.request({
        method: 'PUT',
        url,
        signal: controller.signal,
      }),
      failure = expect(request).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce())
    controller.abort()
    await failure
    expect(onAbort).toHaveBeenCalledOnce()
    expect(wait).not.toHaveBeenCalled()
  })

  it.each([
    ['a transport failure', () => HttpResponse.error(), 5000],
    ['a gateway timeout', () => HttpResponse.json({}, { status: 504 }), 5000],
    [
      'an offline asset',
      () => HttpResponse.json({ errors: [7019] }, { status: 404 }),
      20000,
    ],
  ] as const)(
    'cancels a retry scheduled after %s',
    async (_, response, delay) => {
      const dispatch = vi.fn(response)
      server.use(http.put(url, dispatch))

      const request = client.request({
          method: 'PUT',
          url,
          signal: controller.signal,
        }),
        failure = expect(request).rejects.toMatchObject({ name: 'AbortError' })
      await vi.waitFor(() => {
        expect(wait).toHaveBeenCalledWith(delay, undefined, {
          signal: controller.signal,
        })
      })
      controller.abort()
      await failure
      expect(dispatch).toHaveBeenCalledOnce()
    },
  )

  it.each([
    ['a transport failure', () => HttpResponse.error()],
    ['a gateway timeout', () => HttpResponse.json({}, { status: 504 })],
  ] as const)(
    'can opt out of retrying an ambiguous outcome after %s',
    async (_, response) => {
      const dispatch = vi.fn(response)
      server.use(http.put(url, dispatch))

      await expect(
        client.request({
          method: 'PUT',
          url,
          signal: controller.signal,
          retryOnUncertainOutcome: false,
        }),
      ).rejects.toBeInstanceOf(Error)
      expect(dispatch).toHaveBeenCalledOnce()
      expect(wait).not.toHaveBeenCalled()
    },
  )
})
