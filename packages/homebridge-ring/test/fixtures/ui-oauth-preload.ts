import { createRequire } from 'node:module'

const require = createRequire(
  new URL('../../../ring-client-api/package.json', import.meta.url),
)
const { Agent } = require('undici')
const originalDispatch = Agent.prototype.dispatch,
  fakeOrigin = process.env.TEST_RING_OAUTH_ORIGIN

if (!fakeOrigin) {
  throw new Error('TEST_RING_OAUTH_ORIGIN is required')
}

Agent.prototype.dispatch = function (
  options: { origin: string; path: string },
  handler: unknown,
) {
  if (
    String(options.origin) !== 'https://oauth.ring.com' ||
    options.path !== '/oauth/token'
  ) {
    throw new Error('Unexpected request in UI login test')
  }
  return originalDispatch.call(
    this,
    { ...options, origin: fakeOrigin },
    handler,
  )
}
