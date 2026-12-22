const checkCodeMessage = 'Please check the code and try again'

function responseStatus(error: any): number | undefined {
  // rest-client attaches the HTTP response to the error, or to its `cause`
  return error?.response?.status ?? error?.cause?.response?.status
}

/**
 * Decide what the settings page shows when the 2fa code step fails.
 * - Ring's own wording is kept for rate limiting ("too many 2fa codes",
 *   HTTP 429) and for InvalidAuthResponseError, because retrying the same
 *   code would not help and Ring's text says how long to wait.
 * - Anything else (a wrong or expired code) keeps the simple message.
 */
export function messageForTokenError(
  error: unknown,
  isInvalidAuthResponse = false,
): string {
  const message = error instanceof Error ? error.message : ''

  if (isInvalidAuthResponse && message) {
    return message
  }

  if (
    message &&
    (responseStatus(error) === 429 ||
      /too many|rate.?limit|try again in \d+ ?(minute|second|hour)/i.test(
        message,
      ))
  ) {
    return message
  }

  return checkCodeMessage
}
