import { readFileSync } from 'node:fs'

// Keys that Homebridge adds itself, or that the plugin accepts in code
// without listing them in config.schema.json.
const alwaysKnownKeys = [
  'platform',
  'name',
  '_bridge',
  'externalPorts',
  'controlCenterDisplayName',
  'plugin_map', // added by HOOBS
]

function editDistance(a: string, b: string) {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i)

  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      )
    }
    previous = current
  }

  return previous[b.length]
}

/**
 * Returns one message per top-level config key that is not a known setting.
 * Only reports; never changes the config. Nested objects are not inspected.
 */
export function findUnknownSettings(
  config: Record<string, unknown>,
  schemaKeys: string[],
): string[] {
  const known = new Set([...schemaKeys, ...alwaysKnownKeys])

  return Object.keys(config)
    .filter((key) => !known.has(key))
    .map((key) => {
      const suggestion = schemaKeys
        .map((candidate) => ({
          candidate,
          distance: editDistance(key.toLowerCase(), candidate.toLowerCase()),
        }))
        .filter(({ distance }) => distance <= 2)
        .sort((a, b) => a.distance - b.distance)[0]?.candidate

      return suggestion
        ? `Not a Ring setting, ignored: ${key} (did you mean ${suggestion}?)`
        : `Not a Ring setting, ignored: ${key}`
    })
}

/** Reads the setting names from config.schema.json, or undefined if unreadable. */
export function readSchemaKeys(): string[] | undefined {
  // Source layout has the schema next to this file; the built layout has this
  // file in lib/ and the schema one folder up.
  for (const path of ['./config.schema.json', '../config.schema.json']) {
    try {
      const schema = JSON.parse(
        readFileSync(new URL(path, import.meta.url)).toString(),
      )
      return Object.keys(schema.schema.properties)
    } catch {
      // try the next location
    }
  }
}
