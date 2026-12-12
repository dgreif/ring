import { fork, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { getHardwareId } from 'ring-client-api/util'
import { getSystemId } from '../config.ts'

describe('settings login', () => {
  const children: ChildProcess[] = []
  let server: Server | undefined, storagePath: string | undefined

  afterEach(async () => {
    await Promise.all(
      children.splice(0).map(async (child) => {
        if (child.connected) {
          child.disconnect()
        }
        if (child.exitCode === null && child.signalCode === null) {
          await once(child, 'exit')
        }
      }),
    )
    if (server) {
      await new Promise<void>((resolve, reject) =>
        server!.close((error) => (error ? reject(error) : resolve())),
      )
      server = undefined
    }
    if (storagePath) {
      rmSync(storagePath, { recursive: true, force: true })
      storagePath = undefined
    }
  })

  it('uses the same Ring hardware identity after the UI server restarts', async () => {
    storagePath = mkdtempSync(join(tmpdir(), 'ring-ui-login-'))
    const hardwareIds: string[] = []
    server = createServer((incoming, response) => {
      const hardwareId = incoming.headers.hardware_id
      if (typeof hardwareId !== 'string') {
        response.writeHead(400).end()
        return
      }
      hardwareIds.push(hardwareId)
      response.setHeader('content-type', 'application/json')
      if (!incoming.headers['2fa-code']) {
        response.writeHead(412).end(JSON.stringify({ tsv_state: 'totp' }))
      } else if (hardwareId === hardwareIds[0]) {
        response.end(
          JSON.stringify({
            access_token: 'fake-access-token',
            expires_in: 3600,
            refresh_token: 'fake-refresh-token',
            token_type: 'Bearer',
          }),
        )
      } else {
        response.writeHead(400).end(JSON.stringify({ error: 'wrong device' }))
      }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') {
      throw new Error('Fake OAuth server did not start')
    }
    const fakeOrigin = `http://127.0.0.1:${address.port}`

    async function startUiServer() {
      const child = fork(
        fileURLToPath(new URL('../homebridge-ui/server.ts', import.meta.url)),
        [],
        {
          execArgv: [
            '--conditions=ring-dev',
            '--import',
            fileURLToPath(
              new URL('./fixtures/ui-oauth-preload.ts', import.meta.url),
            ),
          ],
          env: {
            ...process.env,
            HOMEBRIDGE_STORAGE_PATH: storagePath,
            TEST_RING_OAUTH_ORIGIN: fakeOrigin,
          },
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        },
      )
      children.push(child)
      const [ready] = await once(child, 'message', {
        signal: AbortSignal.timeout(10_000),
      })
      expect(ready).toMatchObject({ action: 'ready' })
      return child
    }

    async function request(child: ChildProcess, path: string, body: object) {
      const reply = once(child, 'message', {
        signal: AbortSignal.timeout(10_000),
      })
      child.send({ action: 'request', requestId: path, path, body })
      const [message] = await reply
      return message
    }

    const credentials = { email: 'fake@example.invalid', password: 'fake' },
      first = await startUiServer()
    expect(await request(first, '/send-code', credentials)).toMatchObject({
      action: 'response',
      payload: {
        success: true,
        data: {
          codePrompt: 'Please enter the code from your authenticator app',
        },
      },
    })
    first.disconnect()
    await once(first, 'exit')

    const restarted = await startUiServer()
    expect(
      await request(restarted, '/token', { ...credentials, code: '123456' }),
    ).toMatchObject({
      action: 'response',
      payload: { success: true, data: { refreshToken: expect.any(String) } },
    })
    expect(hardwareIds).toEqual([
      await getHardwareId(getSystemId(storagePath)),
      hardwareIds[0],
    ])
  })
})
