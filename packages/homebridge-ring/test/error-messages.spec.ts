import { describe, expect, it } from 'vitest'
import { messageForTokenError } from '../homebridge-ui/error-messages.ts'

const checkCode = 'Please check the code and try again'

describe('messageForTokenError', () => {
  it('keeps the simple message for a wrong code', () => {
    const wrongCode = new Error('Verification Code is invalid or expired')
    expect(messageForTokenError(wrongCode)).toBe(checkCode)
  })

  it('keeps the simple message for unknown values', () => {
    expect(messageForTokenError(undefined)).toBe(checkCode)
    expect(messageForTokenError('boom')).toBe(checkCode)
    expect(messageForTokenError(new Error('HTTP 500'))).toBe(checkCode)
  })

  it('passes through the too many 2fa codes text from Ring', () => {
    const message =
      'Failed to fetch oauth token from Ring. You have requested too many 2fa codes.  Ring limits 2fa to 10 codes within 10 minutes.  Please try again in 10 minutes. (error: HTTP 429)'
    expect(messageForTokenError(new Error(message))).toBe(message)
  })

  it('passes through the message when the cause is an HTTP 429', () => {
    const error = new Error('HTTP 429', {
      cause: { response: { status: 429 } },
    })
    expect(messageForTokenError(error)).toBe('HTTP 429')
  })

  it('passes through InvalidAuthResponseError text', () => {
    const error = new Error('Received an oauth response without a token')
    expect(messageForTokenError(error, true)).toBe(error.message)
  })
})
