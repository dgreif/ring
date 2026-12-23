import { existsSync, readFileSync } from 'node:fs'

const sensitiveKey =
    /email|password|pass|token|secret|systemid|hardwareid|pincode|^pin$|^hid$/i,
  emailLike = /[^\s@]+@[^\s@]+\.[^\s@]+/,
  redacted = '[redacted]'

/**
 * Copy of a plugin config that is safe to paste into a bug report.
 * - `refreshToken` is replaced by 'set' or 'missing'
 * - any other key containing email, password, pass, token or secret
 *   (any case, any depth, inside arrays too) has its value masked
 * - any remaining string that looks like an email address is masked
 */
export function redactConfig(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactConfig(item))
  }

  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {}

    for (const [key, child] of Object.entries(value)) {
      if (key.toLowerCase() === 'refreshtoken') {
        result[key] = typeof child === 'string' && child ? 'set' : 'missing'
      } else if (sensitiveKey.test(key)) {
        result[key] = redacted
      } else {
        result[key] = redactConfig(child)
      }
    }

    return result
  }

  if (typeof value === 'string' && emailLike.test(value)) {
    return redacted
  }

  return value
}

export interface SupportInfoInput {
  pluginVersion: string
  nodeVersion: string
  platform: string
  arch: string
  docker: boolean
  config: unknown
}

export function buildSupportInfo(input: SupportInfoInput): string {
  return [
    `homebridge-ring: ${input.pluginVersion}`,
    `Node.js: ${input.nodeVersion}`,
    `Platform: ${input.platform} ${input.arch}`,
    `Docker: ${input.docker ? 'yes' : 'no'}`,
    'Config (secrets removed):',
    JSON.stringify(redactConfig(input.config ?? null), null, 2),
  ].join('\n')
}

export function isRunningInDocker(): boolean {
  try {
    return existsSync('/.dockerenv')
  } catch {
    return false
  }
}

export function readPluginVersion(): string {
  // package.json is one level up from source, two levels up from lib/
  for (const relative of ['../package.json', '../../package.json']) {
    try {
      const { name, version } = JSON.parse(
        readFileSync(new URL(relative, import.meta.url), 'utf8'),
      )
      if (name === 'homebridge-ring' && typeof version === 'string') {
        return version
      }
    } catch {
      // try the next location
    }
  }
  return 'unknown'
}
