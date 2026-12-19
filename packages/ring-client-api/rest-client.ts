import {
  delay,
  fromBase64,
  getHardwareId,
  logDebug,
  logError,
  logInfo,
  stringify,
  toBase64,
} from './util.ts'
import type {
  Auth2faResponse,
  AuthTokenResponse,
  SessionResponse,
} from './ring-types.ts'
import { ReplaySubject } from 'rxjs'
import assert from 'assert'
import type { Credentials } from '@eneris/push-receiver/dist/types.d.js'
// Import fetch from the same undici package as Agent. Node's global fetch is
// backed by a bundled undici that can be a different major than the npm
// dependency; passing an undici@8 Agent into global fetch then fails with
// UND_ERR_INVALID_ARG ("invalid onRequestStart method") on Node 22/24.
import {
  Agent,
  fetch as undiciFetch,
  type RequestInit as UndiciRequestInit,
} from 'undici'

interface RequestOptions extends Omit<RequestInit, 'dispatcher'> {
  responseType?: 'json' | 'buffer'
  timeout?: number
  json?: object
  dispatcher?: Agent
}

const fetchAgent = new Agent({
    connections: 6,
    pipelining: 1,
    keepAliveTimeout: 115000,
  }),
  defaultRequestOptions: RequestOptions = {
    responseType: 'json',
    method: 'GET',
    timeout: 20000,
  },
  ringErrorCodes: { [code: number]: string } = {
    7050: 'NO_ASSET',
    7019: 'ASSET_OFFLINE',
    7061: 'ASSET_CELL_BACKUP',
    7062: 'UPDATING',
    7063: 'MAINTENANCE',
  },
  retryableGetOptions = new Set([
    'url',
    'method',
    'timeout',
    'responseType',
    'allowNoResponse',
  ]),
  clientApiBaseUrl = 'https://api.ring.com/clients_api/',
  deviceApiBaseUrl = 'https://api.ring.com/devices/v1/',
  commandsApiBaseUrl = 'https://api.ring.com/commands/v1/',
  appApiBaseUrl = 'https://prd-api-us.prd.rings.solutions/api/v1/',
  apiVersion = 11

export function clientApi(path: string) {
  return clientApiBaseUrl + path
}

export function deviceApi(path: string) {
  return deviceApiBaseUrl + path
}

export function commandsApi(path: string) {
  return commandsApiBaseUrl + path
}

export function appApi(path: string) {
  return appApiBaseUrl + path
}

export interface ExtendedResponse {
  responseTimestamp: number
  timeMillis: number
}

interface ResponseError extends Error {
  response: Pick<Response, 'headers' | 'status'> & { body: any }
}

export class InvalidAuthResponseError extends Error {
  name = 'InvalidAuthResponseError'
}

async function responseToError(response: Response) {
  const error = new Error() as ResponseError
  error.response = {
    headers: response.headers,
    status: response.status,
    body: null,
  }

  try {
    const bodyText = await response.text()

    try {
      error.response.body = JSON.parse(bodyText)
    } catch {
      error.response.body = bodyText
    }
  } catch {
    // ignore
  }

  return error
}

const retryDelayStartMs = 5000,
  retryDelayMaxMs = 60 * 1000

/**
 * Wait before retrying a request that got no response. The wait doubles with
 * each retry up to 60 seconds including jitter. At the cap, jitter spreads
 * retries between 48 and 60 seconds so requests that failed together do not
 * all retry together.
 */
export function getRetryDelay(retryCount: number, random = Math.random) {
  const wait = Math.min(retryDelayStartMs * 2 ** retryCount, retryDelayMaxMs),
    minWait = wait * 0.8,
    maxWait = Math.min(wait * 1.2, retryDelayMaxMs)
  return Math.round(minWait + (maxWait - minWait) * random())
}

async function requestWithRetry<T>(
  requestOptions: RequestOptions & { url: string; allowNoResponse?: boolean },
  retryCount = 0,
  retryOptions?: { signal: AbortSignal },
  onNetworkRetry?: () => Promise<T & ExtendedResponse> | undefined,
): Promise<T & ExtendedResponse> {
  try {
    if (requestOptions.json || requestOptions.responseType === 'json') {
      requestOptions.headers = {
        ...requestOptions.headers,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      }

      if (requestOptions.json) {
        requestOptions.body = JSON.stringify(requestOptions.json)
      }
      delete requestOptions.json
    }

    const options = {
      ...defaultRequestOptions,
      ...requestOptions,
      dispatcher: fetchAgent,
    }

    // If a timeout is provided, create an AbortSignal for it
    if (options.timeout && !options.signal) {
      options.signal = AbortSignal.timeout(options.timeout)
    }

    // undici fetch + undici Agent must stay paired (see import comment)
    const response = await undiciFetch(
        options.url,
        options as UndiciRequestInit,
      ),
      headers = response.headers

    if (!response.ok) {
      const error = await responseToError(response as unknown as Response)
      throw error
    }

    let data: T & ExtendedResponse

    if (options.responseType === 'buffer') {
      const arrayBuffer = await response.arrayBuffer()
      data = Buffer.from(arrayBuffer) as any
    } else {
      const text = await response.text()
      try {
        data = JSON.parse(text)
      } catch {
        data = text as any
      }
    }

    if (data !== null && typeof data === 'object') {
      const date = headers.get('date')
      if (date) {
        data.responseTimestamp = new Date(date).getTime()
      }

      const xTime = headers.get('x-time-millis')
      if (xTime) {
        data.timeMillis = Number(xTime)
      }
    }
    return data
  } catch (e: any) {
    if (
      !e.response &&
      !requestOptions.allowNoResponse &&
      !retryOptions?.signal.aborted
    ) {
      const sharedRetry = onNetworkRetry?.()
      if (sharedRetry) {
        return sharedRetry
      }

      const retryDelay = getRetryDelay(retryCount)
      if (retryCount > 0) {
        let detailedError = `Error: ${e.message}`
        detailedError += e.cause?.message ? `, Cause: ${e.cause.message}` : ''
        detailedError += e.cause?.code ? `, Code: ${e.cause.code}` : ''
        logError(
          `Retry #${retryCount} failed to reach Ring server at ${requestOptions.url}.  ${detailedError}.  Trying again in ${Math.round(retryDelay / 1000)} seconds...`,
        )
        if (e.message.includes('NGHTTP2_ENHANCE_YOUR_CALM')) {
          logError(
            `There is a known issue with your current NodeJS version (${process.version}).  Please see https://github.com/dgreif/ring/wiki/NGHTTP2_ENHANCE_YOUR_CALM-Error for details`,
          )
        }
        logDebug(e)
      }

      if (retryOptions) {
        await new Promise<void>((resolve, reject) => {
          const timeout: { value?: ReturnType<typeof setTimeout> } = {},
            onAbort = () => {
              if (timeout.value) {
                clearTimeout(timeout.value)
              }
              retryOptions.signal.removeEventListener('abort', onAbort)
              reject(retryOptions.signal.reason)
            }
          timeout.value = setTimeout(() => {
            retryOptions.signal.removeEventListener('abort', onAbort)
            resolve()
          }, retryDelay)
          retryOptions.signal.addEventListener('abort', onAbort, { once: true })
        })
      } else {
        await delay(retryDelay)
      }
      return requestWithRetry(
        requestOptions,
        retryCount + 1,
        retryOptions,
        onNetworkRetry,
      )
    }
    throw e
  }
}

export interface EmailAuth {
  email: string
  password: string
  systemId?: string
}

export interface RefreshTokenAuth {
  refreshToken: string
  systemId?: string
}

export interface SessionOptions {
  controlCenterDisplayName?: string
}

/**
 * When a "refreshToken" string is created by this client, it contains not only the refresh token needed to auth with
 * Ring servers, but also the hardware id and other information that needs to be stored across usages of the client
 * The Ring refresh token (rt field) will change over time, but the other fields can be carried over between restarts.
 */
interface AuthConfig {
  rt: string // Refresh Token for Auth
  hid?: string // Hardware ID, to stay consistent after initial token creation
  pnc?: Credentials // Push Notification Credentials
}

function parseAuthConfig(rawRefreshToken?: string): AuthConfig | undefined {
  if (!rawRefreshToken) {
    return
  }

  try {
    const config = JSON.parse(fromBase64(rawRefreshToken))
    assert(config)
    assert(config.rt)
    return config
  } catch {
    return {
      rt: rawRefreshToken,
    }
  }
}

export class RingRestClient {
  public refreshToken
  private authConfig
  private hardwareIdPromise
  private _authPromise: Promise<AuthTokenResponse> | undefined
  private readonly authRetryController = new AbortController()
  private closed = false
  private timeouts: ReturnType<typeof setTimeout>[] = []
  private readonly retryingGetRequests = new Map<string, Promise<unknown>>()
  private ensureOpen() {
    if (this.closed) {
      throw new Error('Ring client is disconnected')
    }
  }
  private clearPreviousAuth() {
    this._authPromise = undefined
  }
  private get authPromise() {
    if (!this._authPromise) {
      if (this.closed) {
        return Promise.reject(new Error('Ring client is disconnected'))
      }
      const authPromise = this.getAuth().catch((error: unknown) => {
        if (this._authPromise === authPromise) {
          this.clearPreviousAuth()
        }
        throw error
      })
      this._authPromise = authPromise

      authPromise
        .then(({ expires_in }) => {
          if (this.closed) {
            return
          }
          // clear the existing auth promise 1 minute before it expires
          const timeout = setTimeout(
            () => {
              if (this._authPromise === authPromise) {
                this.clearPreviousAuth()
              }
            },
            ((expires_in || 3600) - 60) * 1000,
          )
          this.timeouts.push(timeout)
        })
        .catch(() => {
          // ignore these errors here, they should be handled by the function making a rest request
        })
    }

    return this._authPromise
  }
  private sessionPromise?: Promise<SessionResponse> = undefined
  public using2fa = false
  public promptFor2fa?: string
  public onRefreshTokenUpdated = new ReplaySubject<{
    oldRefreshToken?: string
    newRefreshToken: string
  }>(1)
  public onSession = new ReplaySubject<SessionResponse>(1)
  public readonly baseSessionMetadata
  private authOptions

  constructor(authOptions: (EmailAuth | RefreshTokenAuth) & SessionOptions) {
    this.authOptions = authOptions
    this.refreshToken =
      'refreshToken' in authOptions ? authOptions.refreshToken : undefined
    this.authConfig = parseAuthConfig(this.refreshToken)
    this.hardwareIdPromise =
      this.authConfig?.hid || getHardwareId(authOptions.systemId)
    this.baseSessionMetadata = {
      api_version: apiVersion,
      device_model: authOptions.controlCenterDisplayName ?? 'ring-client-api',
    }
  }

  private getGrantData(twoFactorAuthCode?: string) {
    if (this.authConfig?.rt && !twoFactorAuthCode) {
      return {
        grant_type: 'refresh_token',
        refresh_token: this.authConfig.rt,
      }
    }

    const { authOptions } = this
    if ('email' in authOptions) {
      return {
        grant_type: 'password',
        password: authOptions.password,
        username: authOptions.email,
      }
    }

    throw new Error(
      'Refresh token is not valid.  Unable to authenticate with Ring servers.  See https://github.com/dgreif/ring/wiki/Refresh-Tokens',
    )
  }

  async getAuth(twoFactorAuthCode?: string): Promise<AuthTokenResponse> {
    const grantData = this.getGrantData(twoFactorAuthCode)

    try {
      const hardwareId = await this.hardwareIdPromise
      this.ensureOpen()
      const response = await requestWithRetry<AuthTokenResponse>(
          {
            url: 'https://oauth.ring.com/oauth/token',
            json: {
              client_id: 'ring_official_android',
              scope: 'client',
              ...grantData,
            },
            method: 'POST',
            headers: {
              '2fa-support': 'true',
              '2fa-code': twoFactorAuthCode || '',
              hardware_id: hardwareId,
              'User-Agent': 'android:com.ringapp',
            },
          },
          0,
          grantData.refresh_token
            ? { signal: this.authRetryController.signal }
            : undefined,
        ),
        oldRefreshToken = this.refreshToken,
        newRefreshToken: unknown = (
          response as Partial<AuthTokenResponse> | null
        )?.refresh_token

      // Never replace the stored refresh token with one missing `rt` (e.g. an undecodable response body).
      // Persisting it would guarantee `invalid_grant` on the next start, while the old token may still work.
      if (typeof newRefreshToken !== 'string' || !newRefreshToken) {
        throw new InvalidAuthResponseError(
          'Received an oauth response from Ring without a refresh token. The existing refresh token has been kept. If this persists, make sure ring-client-api/homebridge-ring is up to date for your Node.js version.',
        )
      }

      // Store the new refresh token and auth config
      this.authConfig = {
        ...this.authConfig,
        rt: response.refresh_token,
        hid: hardwareId,
      }
      this.refreshToken = toBase64(JSON.stringify(this.authConfig))

      // Emit an event with the new token
      this.onRefreshTokenUpdated.next({
        oldRefreshToken,
        newRefreshToken: this.refreshToken,
      })

      return {
        ...response,
        // Override the refresh token in the response so that consumers of this data get the wrapped version
        refresh_token: this.refreshToken,
      }
    } catch (requestError: any) {
      if (requestError instanceof InvalidAuthResponseError) {
        // Ring did not reject the credentials, so keep them in memory rather than clearing and retrying
        throw requestError
      }

      if (grantData.refresh_token) {
        const response = requestError.response,
          invalidGrant =
            (response?.status === 400 || response?.status === 401) &&
            response.body?.error === 'invalid_grant'

        logError(response || requestError)
        if (invalidGrant) {
          this.refreshToken = undefined
          this.authConfig = undefined
          return this.getAuth()
        }

        const status = response?.status ? ` (HTTP ${response.status})` : ''
        throw new Error(
          `Failed to refresh Ring access token${status}. The existing refresh token has been kept.`,
          { cause: requestError },
        )
      }

      const response = requestError.response || {},
        responseData: Auth2faResponse =
          typeof response.body === 'object' && response.body !== null
            ? response.body
            : {},
        responseError =
          'error' in responseData && typeof responseData.error === 'string'
            ? responseData.error
            : response.status
              ? `HTTP ${response.status}`
              : ''

      if (
        response.status === 412 || // need 2fa code
        (response.status === 400 &&
          responseError.startsWith('Verification Code')) // invalid 2fa code entered
      ) {
        this.using2fa = true

        if (response.status === 400) {
          this.promptFor2fa = 'Invalid 2fa code entered.  Please try again.'
          throw new Error(responseError, { cause: requestError })
        }

        if ('tsv_state' in responseData) {
          const { tsv_state, phone } = responseData,
            prompt =
              tsv_state === 'totp'
                ? 'from your authenticator app'
                : `sent to ${phone} via ${tsv_state}`

          this.promptFor2fa = `Please enter the code ${prompt}`
        } else {
          this.promptFor2fa = 'Please enter the code sent to your text/email'
        }

        throw new Error(
          'Your Ring account is configured to use 2-factor authentication (2fa).  See https://github.com/dgreif/ring/wiki/Refresh-Tokens for details.',
          { cause: requestError },
        )
      }

      const authTypeMessage =
          'refreshToken' in this.authOptions
            ? 'refresh token is'
            : 'email and password are',
        errorMessage =
          'Failed to fetch oauth token from Ring. ' +
          ('error_description' in responseData &&
          responseData.error_description ===
            'too many requests from dependency service'
            ? 'You have requested too many 2fa codes.  Ring limits 2fa to 10 codes within 10 minutes.  Please try again in 10 minutes.'
            : `Verify that your ${authTypeMessage} correct.`) +
          ` (error: ${responseError})`
      logError(requestError.response || requestError)
      logError(errorMessage)
      throw new Error(errorMessage, { cause: requestError })
    }
  }

  private async fetchNewSession(authToken: AuthTokenResponse) {
    return requestWithRetry<SessionResponse>({
      url: clientApi('session'),
      json: {
        device: {
          hardware_id: await this.hardwareIdPromise,
          metadata: this.baseSessionMetadata,
          os: 'android', // can use android, ios, ring-site, windows for sure
        },
      },
      method: 'POST',
      headers: {
        authorization: `Bearer ${authToken.access_token}`,
      },
    })
  }

  getSession(): Promise<SessionResponse> {
    const authPromise = this.authPromise
    return authPromise.then(async (authToken) => {
      try {
        this.ensureOpen()
        const session = await this.fetchNewSession(authToken)
        this.ensureOpen()
        this.onSession.next(session)
        return session
      } catch (e: any) {
        const response = (e as ResponseError).response || {}

        if (response.status === 401) {
          await this.refreshAuth(authPromise)
          return this.getSession()
        }

        if (response.status === 429) {
          const retryAfter = e.response.headers.get('retry-after'),
            waitSeconds = isNaN(retryAfter)
              ? 200
              : Number.parseInt(retryAfter, 10)

          logError(
            `Session response rate limited. Waiting to retry after ${waitSeconds} seconds`,
          )
          await delay((waitSeconds + 1) * 1000)

          logInfo('Retrying session request')
          return this.getSession()
        }
        throw e
      }
    })
  }

  private async refreshAuth(rejectedAuth?: Promise<AuthTokenResponse>) {
    if (!rejectedAuth || this._authPromise === rejectedAuth) {
      this.clearPreviousAuth()
    }
    await this.authPromise
  }

  private refreshSession() {
    const sessionPromise = this.getSession()
    this.sessionPromise = sessionPromise

    sessionPromise
      .finally(() => {
        if (this.closed) {
          return
        }
        // Refresh the session every 12 hours
        // This is needed to keep the session alive for users outside the US, due to Data Residency laws
        // We believe Ring is clearing the session info after ~24 hours, which breaks Push Notifications
        const timeout = setTimeout(
          () => {
            this.refreshSession()
          },
          12 * 60 * 60 * 1000,
        ) // 12 hours
        this.timeouts.push(timeout)
      })
      .catch((e) => {
        if (this.sessionPromise === sessionPromise) {
          this.sessionPromise = undefined
        }
        logError(e)
      })
  }

  request<T = void>(
    options: RequestOptions & { url: string; allowNoResponse?: boolean },
  ): Promise<T & ExtendedResponse> {
    const retryKey = this.getRetryKey(options),
      existingRetry = retryKey && this.retryingGetRequests.get(retryKey)

    if (existingRetry) {
      return existingRetry.then((response) =>
        structuredClone(response),
      ) as Promise<T & ExtendedResponse>
    }

    const requestHolder: { promise?: Promise<T & ExtendedResponse> } = {},
      onNetworkRetry = () => {
        if (!retryKey || !requestHolder.promise) {
          return
        }

        const retryingRequest = this.retryingGetRequests.get(retryKey)
        if (retryingRequest && retryingRequest !== requestHolder.promise) {
          return retryingRequest.then((response) =>
            structuredClone(response),
          ) as Promise<T & ExtendedResponse>
        }

        if (!retryingRequest) {
          this.retryingGetRequests.set(retryKey, requestHolder.promise)
        }
      },
      requestPromise = this.requestInternal(options, onNetworkRetry)
    requestHolder.promise = requestPromise
    if (!retryKey) {
      return requestPromise
    }

    return requestPromise.finally(() => {
      if (this.retryingGetRequests.get(retryKey) === requestPromise) {
        this.retryingGetRequests.delete(retryKey)
      }
    })
  }

  private getRetryKey(
    options: RequestOptions & { url: string; allowNoResponse?: boolean },
  ) {
    if (
      (options.method && options.method.toUpperCase() !== 'GET') ||
      options.allowNoResponse ||
      options.responseType === 'buffer' ||
      Object.keys(options).some((key) => !retryableGetOptions.has(key))
    ) {
      return undefined
    }

    return JSON.stringify([
      options.url,
      options.timeout ?? defaultRequestOptions.timeout,
      options.responseType ?? defaultRequestOptions.responseType,
    ])
  }

  private async requestInternal<T = void>(
    options: RequestOptions & { url: string; allowNoResponse?: boolean },
    onNetworkRetry: () => Promise<T & ExtendedResponse> | undefined,
  ): Promise<T & ExtendedResponse> {
    const hardwareId = await this.hardwareIdPromise,
      url = options.url! as string,
      initialSessionPromise = this.sessionPromise
    let requestAuth: Promise<AuthTokenResponse> | undefined

    try {
      this.ensureOpen()
      await initialSessionPromise
      requestAuth = this.authPromise
      const authTokenResponse = await requestAuth
      this.ensureOpen()

      return await requestWithRetry<T>(
        {
          ...options,
          headers: {
            ...options.headers,
            authorization: `Bearer ${authTokenResponse.access_token}`,
            hardware_id: hardwareId,
            'User-Agent': 'android:com.ringapp',
          },
        },
        0,
        undefined,
        onNetworkRetry,
      )
    } catch (e: any) {
      const response = (e as ResponseError).response || {}

      if (response.status === 401) {
        await this.refreshAuth(requestAuth)
        return this.requestInternal(options, onNetworkRetry)
      }

      if (response.status === 504) {
        // Gateway Timeout.  These should be recoverable, but wait a few seconds just to be on the safe side
        await delay(5000)
        return this.requestInternal(options, onNetworkRetry)
      }

      if (
        response.status === 404 &&
        response.body &&
        Array.isArray(response.body.errors)
      ) {
        const errors = response.body.errors,
          errorText = errors
            .map((code: number) => ringErrorCodes[code])
            .filter((x?: string) => x)
            .join(', ')

        if (errorText) {
          logError(
            `http request failed.  ${url} returned errors: (${errorText}).  Trying again in 20 seconds`,
          )

          await delay(20000)
          return this.requestInternal(options, onNetworkRetry)
        }
        logError(
          `http request failed.  ${url} returned unknown errors: (${stringify(
            errors,
          )}).`,
        )
      }

      if (response.status === 404 && url.startsWith(clientApiBaseUrl)) {
        logError('404 from endpoint ' + url)
        if (response.body?.error?.includes(hardwareId)) {
          logError(
            'Session hardware_id not found.  Creating a new session and trying again.',
          )
          if (this.sessionPromise === initialSessionPromise) {
            this.refreshSession()
          }
          return this.requestInternal(options, onNetworkRetry)
        }

        throw new Error(
          'Not found with response: ' + stringify(response.body),
          {
            cause: e,
          },
        )
      }

      if (response.status) {
        logError(
          `Request to ${url} failed with status ${
            response.status
          }. Response body: ${stringify(response.body)}`,
        )
      } else if (!options.allowNoResponse) {
        logError(`Request to ${url} failed:`)
        logError(e)
      }

      throw e
    }
  }

  getCurrentAuth() {
    return this.authPromise
  }

  clearTimeouts() {
    this.timeouts.forEach(clearTimeout)
  }

  close() {
    this.closed = true
    this.authRetryController.abort()
    this.clearTimeouts()
  }

  get _internalOnly_pushNotificationCredentials() {
    return this.authConfig?.pnc
  }

  set _internalOnly_pushNotificationCredentials(
    credentials: Credentials | undefined,
  ) {
    if (!this.refreshToken || !this.authConfig) {
      throw new Error(
        'Cannot set push notification credentials without a refresh token',
      )
    }

    const oldRefreshToken = this.refreshToken
    this.authConfig = {
      ...this.authConfig,
      pnc: credentials,
    }

    // SOMEDAY: refactor the conversion from auth config to refresh token - DRY from above
    const newRefreshToken = toBase64(JSON.stringify(this.authConfig))
    if (newRefreshToken === oldRefreshToken) {
      // No change, so we don't need to emit an updated refresh token
      return
    }

    // Save and emit the updated refresh token
    this.refreshToken = newRefreshToken
    this.onRefreshTokenUpdated.next({
      oldRefreshToken,
      newRefreshToken,
    })
  }
}
