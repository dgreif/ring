/* eslint-disable no-console */
import {
  HomebridgePluginUiServer,
  RequestError,
} from '@homebridge/plugin-ui-utils'

import {
  InvalidAuthResponseError,
  RingRestClient,
} from 'ring-client-api/rest-client'
import {
  buildSupportInfo,
  isRunningInDocker,
  readPluginVersion,
} from './support-info.ts'
import { controlCenterDisplayName, getSystemId } from '../config.ts'

interface LoginRequest {
  email: string
  password: string
}

interface TokenRequest {
  email: string
  password: string
  code: string
}

function loginIdentity(storagePath?: string) {
  return {
    controlCenterDisplayName,
    systemId: storagePath ? getSystemId(storagePath) : undefined,
  }
}

class PluginUiServer extends HomebridgePluginUiServer {
  restClient?: RingRestClient

  constructor() {
    super()

    this.onRequest('/send-code', this.generateCode)
    this.onRequest('/token', this.generateToken)
    this.onRequest('/support-info', this.supportInfo)

    this.ready()
  }

  supportInfo = (payload?: { config?: unknown }) =>
    buildSupportInfo({
      pluginVersion: readPluginVersion(),
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      docker: isRunningInDocker(),
      config: payload?.config,
    })

  generateCode = async ({ email, password }: LoginRequest) => {
    console.log(`Logging in with email '${email}'`)
    this.restClient = new RingRestClient({
      email,
      password,
      ...loginIdentity(this.homebridgeStoragePath),
    })

    try {
      const { refresh_token } = await this.restClient.getCurrentAuth()

      // If we get here, 2fa was not required.  I'm not sure this is possible anymore, but it's here just in case
      return { refreshToken: refresh_token }
    } catch (e: any) {
      if (this.restClient.promptFor2fa) {
        console.log(this.restClient.promptFor2fa)
        return { codePrompt: this.restClient.promptFor2fa }
      }

      console.error(e)
      throw new RequestError(e.message, e)
    }
  }

  generateToken = async ({ email, password, code }: TokenRequest) => {
    // use the existing restClient to avoid sending a token again
    this.restClient =
      this.restClient ||
      new RingRestClient({
        email,
        password,
        ...loginIdentity(this.homebridgeStoragePath),
      })
    console.log(`Getting token for ${email}`)

    try {
      const authResponse = await this.restClient.getAuth(code)

      return { refreshToken: authResponse.refresh_token }
    } catch (e: any) {
      if (e instanceof InvalidAuthResponseError) {
        console.error(e)
        throw new RequestError(e.message, e)
      }

      console.error('Incorrect 2fa Code')
      throw new RequestError('Please check the code and try again', e)
    }
  }
}

function startPluginUiServer() {
  return new PluginUiServer()
}

startPluginUiServer()
