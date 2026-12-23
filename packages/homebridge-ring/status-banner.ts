import type { StatusFile } from './status-file.ts'

export type BannerLevel = 'success' | 'warning' | 'danger' | 'info'

export interface Banner {
  level: BannerLevel
  /** May contain `{time}`; the settings page swaps it for the time in the viewer's own time zone. */
  text: string
  /** ISO time that `{time}` stands for, when the text uses it */
  at?: string
}

export const timePlaceholder = '{time}'

/** Turns the status file (or its absence) into the banner shown at the top of the settings page. */
export function getBanner(status: StatusFile | null): Banner {
  if (!status) {
    return {
      level: 'info',
      text: 'No connection recorded yet. Restart Homebridge after saving.',
    }
  }

  const { at, result } = status.lastConnect,
    count = status.devices.length

  switch (result) {
    case 'ok':
      return {
        level: 'success',
        text: `Connected at ${timePlaceholder}, ${count} ${count === 1 ? 'device' : 'devices'}`,
        at,
      }
    case 'token-rejected':
      return {
        level: 'danger',
        text: 'Ring rejected your token: click Generate New Refresh Token',
        at,
      }
    case 'unreachable':
      return {
        level: 'warning',
        text: `Ring could not be reached at ${timePlaceholder}`,
        at,
      }
    default:
      return {
        level: 'danger',
        text: `Connecting to Ring failed at ${timePlaceholder}. See the Homebridge log for details.`,
        at,
      }
  }
}

/** Fills in `{time}` using the given formatter. Used by the page, and tested here. */
export function renderBannerText(
  banner: Banner,
  formatTime: (iso: string) => string,
): string {
  return banner.at
    ? banner.text.replace(timePlaceholder, formatTime(banner.at))
    : banner.text
}
