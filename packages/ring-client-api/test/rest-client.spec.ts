import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import {
  getRetryDelay,
  InvalidAuthResponseError,
  RingRestClient,
} from '../rest-client.ts'
import { RingApi } from '../api.ts'
import { clearTimeouts, getHardwareId, toBase64 } from '../util.ts'
import * as util from '../util.ts'
import { firstValueFrom } from 'rxjs'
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

let sessionCreatedCount = 0,
  failNextSessionCreation = false,
  failNextAuthRefresh = false,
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
          if (
            body.refresh_token === secondRefreshToken &&
            failNextAuthRefresh
          ) {
            failNextAuthRefresh = false
            return HttpResponse.json({ error: 'server_error' }, { status: 503 })
          }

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
        if (failNextSessionCreation) {
          failNextSessionCreation = false
          return HttpResponse.json({}, { status: 401 })
        }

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
  failNextSessionCreation = false
  failNextAuthRefresh = false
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

  it('reports an empty refresh token without making a token request', async () => {
    let requests = 0
    server.use(
      http.post('https://oauth.ring.com/oauth/token', () => {
        requests++
        return HttpResponse.json({})
      }),
    )
    client = new RingRestClient({ refreshToken: '' })

    await expect(client.getAuth()).rejects.toThrow(
      'Refresh token is not valid.  Unable to authenticate with Ring servers.',
    )
    expect(requests).toBe(0)
  })

  it.each([
    [503, 'server_error'],
    [503, 'invalid_grant'],
    [401, 'upstream_failure'],
  ])(
    'keeps the refresh token and recovers after HTTP %i with %s',
    async (status, error) => {
      let requests = 0
      server.use(
        http.post('https://oauth.ring.com/oauth/token', () => {
          requests++
          return HttpResponse.json({ error }, { status })
        }),
      )
      const logError = vi.spyOn(util, 'logError').mockImplementation(() => {}),
        originalToken = await wrapRefreshToken(refreshToken),
        updates: unknown[] = []
      client = new RingRestClient({ refreshToken: originalToken })
      client.onRefreshTokenUpdated.subscribe((update) => updates.push(update))

      try {
        await expect(client.getCurrentAuth()).rejects.toMatchObject({
          message: `Failed to refresh Ring access token (HTTP ${status}). The existing refresh token has been kept.`,
          cause: {
            response: { status, body: { error } },
          },
        })
        expect(requests).toBe(1)
        expect(logError).toHaveBeenCalledWith(
          expect.objectContaining({
            status,
            body: { error },
          }),
        )
        expect(client.refreshToken).toBe(originalToken)
        expect(updates).toEqual([])

        server.resetHandlers()
        expect(await client.getCurrentAuth()).toMatchObject({
          access_token: accessToken,
          refresh_token: await wrapRefreshToken(secondRefreshToken),
        })
        expect(updates).toEqual([
          {
            oldRefreshToken: originalToken,
            newRefreshToken: await wrapRefreshToken(secondRefreshToken),
          },
        ])
      } finally {
        logError.mockRestore()
      }
    },
  )

  it.each([400, 401])(
    'clears a refresh token explicitly rejected as invalid_grant with HTTP %i',
    async (status) => {
      let requests = 0
      server.use(
        http.post('https://oauth.ring.com/oauth/token', () => {
          requests++
          return HttpResponse.json({ error: 'invalid_grant' }, { status })
        }),
      )
      client = new RingRestClient({ refreshToken: 'invalid-token' })

      await expect(client.getCurrentAuth()).rejects.toThrow(
        'Refresh token is not valid.  Unable to authenticate with Ring servers.',
      )
      expect(client.refreshToken).toBeUndefined()
      expect(requests).toBe(1)
    },
  )

  it('falls back to email authentication after an invalid refresh grant', async () => {
    client = new RingRestClient({ email, password })
    await client.getAuth(twoFactorAuthCode)
    server.use(
      http.post('https://oauth.ring.com/oauth/token', async ({ request }) => {
        const body = await request.clone().json()
        if (
          typeof body === 'object' &&
          body !== null &&
          'grant_type' in body &&
          body.grant_type === 'refresh_token'
        ) {
          return HttpResponse.json({ error: 'invalid_grant' }, { status: 401 })
        }
      }),
    )

    await expect(client.getAuth()).rejects.toThrow(
      'Your Ring account is configured to use 2-factor authentication',
    )
    expect(client.promptFor2fa).toEqual(
      `Please enter the code sent to ${phone} via sms`,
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

  it('still emits a genuine OAuth rotation that finishes after disconnect', async () => {
    let finishAuth!: () => void, authStarted!: () => void
    const started = new Promise<void>((resolve) => {
        authStarted = resolve
      }),
      pendingAuth = new Promise<void>((resolve) => {
        finishAuth = resolve
      }),
      api = new RingApi({ refreshToken }),
      updates: unknown[] = []
    client = api.restClient
    api.onRefreshTokenUpdated.subscribe((update) => updates.push(update))
    server.use(
      http.post('https://oauth.ring.com/oauth/token', async () => {
        authStarted()
        await pendingAuth
        return HttpResponse.json({
          access_token: accessToken,
          expires_in: 3600,
          refresh_token: secondRefreshToken,
        })
      }),
    )

    const auth = client.getCurrentAuth()
    await started
    api.disconnect()
    finishAuth()
    await auth

    expect(updates).toEqual([
      {
        oldRefreshToken: refreshToken,
        newRefreshToken: await wrapRefreshToken(secondRefreshToken),
      },
    ])
  })

  it('shares an in-flight rotation with a replacement API and retains push credentials', async () => {
    const started = Promise.withResolvers<void>(),
      pending = Promise.withResolvers<void>(),
      firstApi = new RingApi({ refreshToken }),
      updates: Array<{ oldRefreshToken?: string; newRefreshToken: string }> =
        [],
      credentials = {
        fcm: {
          token: 'fcm-token',
          installation: {
            token: 'installation',
            createdAt: 0,
            expiresIn: 100,
            refreshToken: 'refresh',
            fid: 'fid',
          },
        },
        gcm: {
          androidId: 'id',
          securityToken: 'security',
          appId: 'app',
          token: 'gcm',
        },
        keys: { privateKey: 'private', publicKey: 'public', authSecret: 'key' },
        config: { projectId: 'project', vapidKey: 'vapid', bundleId: 'ring' },
      }
    let authRequests = 0
    client = firstApi.restClient
    firstApi.onRefreshTokenUpdated.subscribe((update) => updates.push(update))
    server.use(
      http.post('https://oauth.ring.com/oauth/token', async () => {
        authRequests++
        started.resolve()
        await pending.promise
        return HttpResponse.json({
          access_token: accessToken,
          expires_in: 3600,
          refresh_token: secondRefreshToken,
        })
      }),
    )
    const first = client.getCurrentAuth()
    await started.promise
    firstApi.disconnect({ preserveRestClient: true })
    const replacement = new RingApi({ refreshToken }, client),
      second = replacement.restClient.getCurrentAuth()

    await new Promise((resolve) => setImmediate(resolve))
    expect(authRequests).toBe(1)
    pending.resolve()
    await Promise.all([first, second])
    replacement.restClient._internalOnly_pushNotificationCredentials =
      credentials

    expect(updates).toHaveLength(2)
    expect(updates[1].oldRefreshToken).toBe(updates[0].newRefreshToken)
    expect(
      JSON.parse(Buffer.from(updates[1].newRefreshToken, 'base64').toString()),
    ).toMatchObject({ rt: secondRefreshToken, pnc: credentials })
    replacement.disconnect()
  })

  it('stops OAuth network retries on shutdown without leaving auth pending', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let requests = 0
    server.use(
      http.post('https://oauth.ring.com/oauth/token', () => {
        requests++
        return HttpResponse.error()
      }),
    )
    const api = new RingApi({ refreshToken }),
      logError = vi.spyOn(util, 'logError').mockImplementation(() => {})
    client = api.restClient
    const failed = expect(client.getCurrentAuth()).rejects.toThrow(
      'Failed to refresh Ring access token',
    )
    try {
      await vi.waitFor(() => expect(requests).toBe(1))
      await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0))
      api.disconnect()
      await failed
      expect(requests).toBe(1)
    } finally {
      vi.useRealTimers()
      logError.mockRestore()
    }
  })

  it('does not start an OAuth request after shutdown while hardware ID is pending', async () => {
    const hardwareId = Promise.withResolvers<string>(),
      mockHardwareId = vi
        .spyOn(util, 'getHardwareId')
        .mockReturnValue(hardwareId.promise),
      logError = vi.spyOn(util, 'logError').mockImplementation(() => {})
    let requests = 0
    server.use(
      http.post('https://oauth.ring.com/oauth/token', () => {
        requests++
        return HttpResponse.json({})
      }),
    )
    const api = new RingApi({ refreshToken })
    client = api.restClient
    const failure = expect(client.getCurrentAuth()).rejects.toThrow(
      'Failed to refresh Ring access token',
    )
    api.disconnect()
    hardwareId.resolve('hardware-id')
    try {
      await failure
      expect(requests).toBe(0)
    } finally {
      mockHardwareId.mockRestore()
      logError.mockRestore()
    }
  })

  it('persists in-flight auth after shutdown without starting its pending request', async () => {
    const started = Promise.withResolvers<void>(),
      pending = Promise.withResolvers<void>(),
      logError = vi.spyOn(util, 'logError').mockImplementation(() => {}),
      api = new RingApi({ refreshToken }),
      updates: unknown[] = []
    let requests = 0
    client = api.restClient
    api.onRefreshTokenUpdated.subscribe((update) => updates.push(update))
    server.use(
      http.post('https://oauth.ring.com/oauth/token', async () => {
        started.resolve()
        await pending.promise
        return HttpResponse.json({
          access_token: accessToken,
          refresh_token: secondRefreshToken,
          expires_in: 3600,
        })
      }),
      http.get('https://api.ring.com/clients_api/after-shutdown', () => {
        requests++
        return HttpResponse.json({})
      }),
    )
    const failure = expect(
      client.request({
        url: 'https://api.ring.com/clients_api/after-shutdown',
      }),
    ).rejects.toThrow('Ring client is disconnected')
    try {
      await started.promise
      api.disconnect()
      pending.resolve()
      await failure
      expect(requests).toBe(0)
      expect(updates).toEqual([
        {
          oldRefreshToken: refreshToken,
          newRefreshToken: await wrapRefreshToken(secondRefreshToken),
        },
      ])
    } finally {
      pending.resolve()
      logError.mockRestore()
    }
  })

  it('continues a pending OAuth retry when replacing a disconnected API', async () => {
    let requests = 0
    server.use(
      http.post('https://oauth.ring.com/oauth/token', () => {
        requests++
        return requests === 1
          ? HttpResponse.error()
          : HttpResponse.json({
              access_token: accessToken,
              refresh_token: secondRefreshToken,
              expires_in: 3600,
            })
      }),
    )
    const api = new RingApi({ refreshToken }),
      random = vi.spyOn(Math, 'random').mockReturnValue(0)
    client = api.restClient
    const first = client.getCurrentAuth()
    try {
      await vi.waitFor(() => expect(requests).toBe(1))
      api.disconnect({ preserveRestClient: true })
      const replacement = new RingApi({ refreshToken }, client)
      await Promise.all([first, replacement.restClient.getCurrentAuth()])
      expect(requests).toBe(2)
      replacement.disconnect()
    } finally {
      random.mockRestore()
      client.close()
    }
  }, 10000)

  it('recovers from an OAuth outage longer than three retries', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let requests = 0
    server.use(
      http.post('https://oauth.ring.com/oauth/token', () => {
        requests++
        return requests <= 4
          ? HttpResponse.error()
          : HttpResponse.json({
              access_token: accessToken,
              refresh_token: secondRefreshToken,
              expires_in: 3600,
            })
      }),
    )
    const logError = vi.spyOn(util, 'logError').mockImplementation(() => {}),
      random = vi.spyOn(Math, 'random').mockReturnValue(0)
    client = new RingRestClient({ refreshToken })
    try {
      const auth = client.getCurrentAuth(),
        advanceRetry = async (attempt: number, wait: number) => {
          await vi.waitFor(() => expect(requests).toBe(attempt))
          await vi.advanceTimersByTimeAsync(wait)
        }
      for (const [retry, wait] of [4000, 8000, 16000, 32000].entries()) {
        await advanceRetry(retry + 1, wait)
      }
      await vi.waitFor(() => expect(requests).toBe(5))
      await expect(auth).resolves.toMatchObject({
        access_token: accessToken,
        refresh_token: await wrapRefreshToken(secondRefreshToken),
      })
      expect(requests).toBe(5)
      expect(client.refreshToken).toBe(
        await wrapRefreshToken(secondRefreshToken),
      )
    } finally {
      vi.useRealTimers()
      logError.mockRestore()
      random.mockRestore()
      client.close()
    }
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

      await expect(() => client.getCurrentAuth()).rejects.toThrow(
        InvalidAuthResponseError,
      )
      expect(client.refreshToken).toEqual(wrappedRefreshToken)
      expect(updates).toEqual([])

      // recovers with the same token once Ring responds normally
      server.resetHandlers()
      expect(await client.getCurrentAuth()).toMatchObject({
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

  it('shares one OAuth refresh between concurrent requests rejected with the same access token', async () => {
    const refresh = Promise.withResolvers<void>(),
      refreshStarted = Promise.withResolvers<void>()
    let authRequests = 0,
      rejectedRequests = 0
    server.use(
      http.post('https://oauth.ring.com/oauth/token', async () => {
        const requestNumber = ++authRequests
        if (requestNumber > 1) {
          refreshStarted.resolve()
          await refresh.promise
        }
        return HttpResponse.json({
          access_token: requestNumber === 1 ? accessToken : secondAccessToken,
          refresh_token:
            requestNumber === 1 ? secondRefreshToken : thirdRefreshToken,
          expires_in: 3600,
        })
      }),
      http.get('https://api.ring.com/clients_api/concurrent', ({ request }) => {
        if (request.headers.get('authorization') === `Bearer ${accessToken}`) {
          rejectedRequests++
          return HttpResponse.json({}, { status: 401 })
        }
        return HttpResponse.json([])
      }),
    )
    client = new RingRestClient({ refreshToken })
    await client.getCurrentAuth()
    const requests = Promise.all([
      client.request({ url: 'https://api.ring.com/clients_api/concurrent' }),
      client.request({ url: 'https://api.ring.com/clients_api/concurrent' }),
    ])
    try {
      await refreshStarted.promise
      await vi.waitFor(() => expect(rejectedRequests).toBe(2))
      await new Promise((resolve) => setImmediate(resolve))
      expect(authRequests).toBe(2)
    } finally {
      refresh.resolve()
      await requests
    }
  })

  it('does not refresh again when an old 401 arrives after a successful refresh', async () => {
    const releaseOldResponse = Promise.withResolvers<void>(),
      oldRequestStarted = Promise.withResolvers<void>()
    let authRequests = 0
    server.use(
      http.post('https://oauth.ring.com/oauth/token', () => {
        const requestNumber = ++authRequests
        return HttpResponse.json({
          access_token: requestNumber === 1 ? accessToken : secondAccessToken,
          refresh_token:
            requestNumber === 1 ? secondRefreshToken : thirdRefreshToken,
          expires_in: 3600,
        })
      }),
      http.get(
        'https://api.ring.com/clients_api/:name',
        async ({ request, params }) => {
          if (
            request.headers.get('authorization') === `Bearer ${accessToken}`
          ) {
            if (params.name === 'slow') {
              oldRequestStarted.resolve()
              await releaseOldResponse.promise
            }
            return HttpResponse.json({}, { status: 401 })
          }
          return HttpResponse.json([])
        },
      ),
    )
    client = new RingRestClient({ refreshToken })
    await client.getCurrentAuth()
    const slow = client.request({
      url: 'https://api.ring.com/clients_api/slow',
    })
    await oldRequestStarted.promise
    try {
      await client.request({ url: 'https://api.ring.com/clients_api/fast' })
      expect(authRequests).toBe(2)
    } finally {
      releaseOldResponse.resolve()
    }
    await slow
    expect(authRequests).toBe(2)
  })

  it('shares one OAuth refresh between concurrent rejected sessions', async () => {
    const refresh = Promise.withResolvers<void>(),
      refreshStarted = Promise.withResolvers<void>()
    let authRequests = 0,
      rejectedSessions = 0
    server.use(
      http.post('https://oauth.ring.com/oauth/token', async () => {
        const requestNumber = ++authRequests
        if (requestNumber > 1) {
          refreshStarted.resolve()
          await refresh.promise
        }
        return HttpResponse.json({
          access_token: requestNumber === 1 ? accessToken : secondAccessToken,
          refresh_token:
            requestNumber === 1 ? secondRefreshToken : thirdRefreshToken,
          expires_in: 3600,
        })
      }),
      http.post('https://api.ring.com/clients_api/session', ({ request }) => {
        if (request.headers.get('authorization') === `Bearer ${accessToken}`) {
          rejectedSessions++
          return HttpResponse.json({}, { status: 401 })
        }
        return HttpResponse.json({ profile: { id: 1234 } })
      }),
    )
    client = new RingRestClient({ refreshToken })
    await client.getCurrentAuth()
    const sessions = Promise.all([client.getSession(), client.getSession()])
    try {
      await refreshStarted.promise
      await vi.waitFor(() => expect(rejectedSessions).toBe(2))
      await new Promise((resolve) => setImmediate(resolve))
      expect(authRequests).toBe(2)
    } finally {
      refresh.resolve()
      await sessions
    }
  })

  it('retries requests after session recreation and auth refresh both fail', async () => {
    const originalRefreshToken = await wrapRefreshToken(refreshToken)
    client = new RingRestClient({ refreshToken: originalRefreshToken })
    failNextSessionCreation = true
    failNextAuthRefresh = true

    await expect(
      client.request({
        url: 'https://api.ring.com/clients_api/some_endpoint',
      }),
    ).rejects.toThrow(
      'Failed to refresh Ring access token (HTTP 503). The existing refresh token has been kept.',
    )
    expect(client.refreshToken).toBe(await wrapRefreshToken(secondRefreshToken))

    await expect(
      client.request({
        url: 'https://api.ring.com/clients_api/some_endpoint',
      }),
    ).resolves.toEqual([])
  })
})

describe('retries without a response', () => {
  it('doubles the wait with jitter capped at 60 seconds', () => {
    const waits = [0, 1, 2, 3, 4, 5, 6, 10, 8000].map((retryCount) =>
      getRetryDelay(retryCount, () => 0.5),
    )
    expect(waits).toEqual([
      5000, 10000, 20000, 40000, 54000, 54000, 54000, 54000, 54000,
    ])
    expect(getRetryDelay(0, () => 0)).toBe(4000)
    expect(getRetryDelay(0, () => 1)).toBe(6000)
    expect(getRetryDelay(8000, () => 0)).toBe(48000)
    expect(getRetryDelay(8000, () => 0.5)).toBe(54000)
    expect(getRetryDelay(8000, () => 1)).toBe(60000)
  })

  it('recovers after network errors with a maximum wait of 60 seconds', async () => {
    let attempts = 0
    server.use(
      http.get('https://api.ring.com/clients_api/unreachable', () => {
        attempts++
        return attempts <= 6 ? HttpResponse.error() : HttpResponse.json([])
      }),
    )
    vi.spyOn(Math, 'random').mockReturnValue(1)
    vi.spyOn(util, 'logError').mockImplementation(() => {})
    vi.spyOn(util, 'logDebug').mockImplementation(() => {})
    const delay = vi.spyOn(util, 'delay').mockResolvedValue(undefined)

    try {
      client = new RingRestClient({ refreshToken })
      const response = await client.request({
        url: 'https://api.ring.com/clients_api/unreachable',
      })

      expect(response).toEqual([])
      expect(attempts).toBe(7)
      expect(delay.mock.calls.map(([ms]) => ms)).toEqual([
        6000, 12000, 24000, 48000, 60000, 60000,
      ])
    } finally {
      vi.restoreAllMocks()
    }
  })

  describe('maxRetries', () => {
    it('stops retrying gateway timeouts after maxRetries', async () => {
      let attempts = 0
      server.use(
        http.get('https://api.ring.com/device_info/v3/devices', () => {
          attempts++
          return HttpResponse.json({}, { status: 504 })
        }),
      )
      vi.spyOn(util, 'logError').mockImplementation(() => {})
      const delay = vi.spyOn(util, 'delay').mockResolvedValue(undefined)

      try {
        client = new RingRestClient({ refreshToken })
        await expect(
          client.request({
            url: 'https://api.ring.com/device_info/v3/devices',
            maxRetries: 1,
          }),
        ).rejects.toMatchObject({ response: { status: 504 } })

        expect(attempts).toBe(2)
        expect(delay.mock.calls.map(([ms]) => ms)).toEqual([5000])
      } finally {
        vi.restoreAllMocks()
      }
    })

    it('stops retrying network errors after maxRetries', async () => {
      let attempts = 0
      server.use(
        http.get('https://api.ring.com/device_info/v3/devices', () => {
          attempts++
          return HttpResponse.error()
        }),
      )
      vi.spyOn(util, 'logError').mockImplementation(() => {})
      vi.spyOn(util, 'logDebug').mockImplementation(() => {})
      vi.spyOn(util, 'delay').mockResolvedValue(undefined)

      try {
        client = new RingRestClient({ refreshToken })
        await expect(
          client.request({
            url: 'https://api.ring.com/device_info/v3/devices',
            maxRetries: 1,
          }),
        ).rejects.toThrow()

        expect(attempts).toBe(2)
      } finally {
        vi.restoreAllMocks()
      }
    })

    it('shares one retry budget between gateway timeouts and network errors', async () => {
      let attempts = 0
      server.use(
        http.get('https://api.ring.com/device_info/v3/devices', () => {
          attempts++
          return attempts === 1
            ? HttpResponse.json({}, { status: 504 })
            : HttpResponse.error()
        }),
      )
      vi.spyOn(util, 'logError').mockImplementation(() => {})
      vi.spyOn(util, 'logDebug').mockImplementation(() => {})
      vi.spyOn(util, 'delay').mockResolvedValue(undefined)

      try {
        client = new RingRestClient({ refreshToken })
        await expect(
          client.request({
            url: 'https://api.ring.com/device_info/v3/devices',
            maxRetries: 1,
          }),
        ).rejects.toThrow()

        // One retry in total: the 504 used it, so the network error is final
        expect(attempts).toBe(2)
      } finally {
        vi.restoreAllMocks()
      }
    })

    it('shares one retry budget between network errors and gateway timeouts', async () => {
      let attempts = 0
      server.use(
        http.get('https://api.ring.com/device_info/v3/devices', () => {
          attempts++
          return attempts === 1
            ? HttpResponse.error()
            : HttpResponse.json({}, { status: 504 })
        }),
      )
      vi.spyOn(util, 'logError').mockImplementation(() => {})
      vi.spyOn(util, 'logDebug').mockImplementation(() => {})
      vi.spyOn(util, 'delay').mockResolvedValue(undefined)

      try {
        client = new RingRestClient({ refreshToken })
        await expect(
          client.request({
            url: 'https://api.ring.com/device_info/v3/devices',
            maxRetries: 1,
          }),
        ).rejects.toMatchObject({ response: { status: 504 } })

        // The network error used the retry, so the 504 is not retried
        expect(attempts).toBe(2)
      } finally {
        vi.restoreAllMocks()
      }
    })

    it('logs known Ring errors when the retry limit is reached', async () => {
      let attempts = 0
      server.use(
        http.get('https://api.ring.com/device_info/v3/devices', () => {
          attempts++
          return HttpResponse.json({ errors: [7050] }, { status: 404 })
        }),
      )
      const logError = vi.spyOn(util, 'logError').mockImplementation(() => {})
      vi.spyOn(util, 'delay').mockResolvedValue(undefined)

      try {
        client = new RingRestClient({ refreshToken })
        await expect(
          client.request({
            url: 'https://api.ring.com/device_info/v3/devices',
            maxRetries: 1,
          }),
        ).rejects.toMatchObject({ response: { status: 404 } })

        expect(attempts).toBe(2)
        const messages = logError.mock.calls.map(([m]) => String(m))
        expect(
          messages.some((m) => m.includes('retry limit was reached')),
        ).toBe(true)
        expect(messages.some((m) => m.includes('unknown errors'))).toBe(false)
      } finally {
        vi.restoreAllMocks()
      }
    })

    it('gives up on a request that never answers', async () => {
      server.use(
        http.get('https://api.ring.com/device_info/v3/devices', async () => {
          await new Promise(() => {}) // never responds
          return HttpResponse.json({})
        }),
      )
      vi.spyOn(util, 'logError').mockImplementation(() => {})
      vi.spyOn(util, 'logDebug').mockImplementation(() => {})

      try {
        client = new RingRestClient({ refreshToken })
        await expect(
          client.request({
            url: 'https://api.ring.com/device_info/v3/devices',
            maxRetries: 0,
            timeout: 50,
          }),
        ).rejects.toThrow()
      } finally {
        vi.restoreAllMocks()
      }
    })
  })
})
