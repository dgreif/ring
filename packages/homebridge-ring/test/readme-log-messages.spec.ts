import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const packagesDir = new URL('../../', import.meta.url),
  readme = readFileSync(new URL('../README.md', import.meta.url)).toString()

function sourceText() {
  return ['homebridge-ring', 'ring-client-api']
    .flatMap((pkg) => {
      const dir = new URL(`${pkg}/`, packagesDir)
      return readdirSync(dir)
        .filter((file) => file.endsWith('.ts') && !file.endsWith('.d.ts'))
        .map((file) => readFileSync(new URL(file, dir)).toString())
    })
    .join('\n')
}

function loggedFragments() {
  const section = readme
    .split('## Troubleshooting by log message')[1]
    ?.split(/\n## /)[0]

  return (section ?? '')
    .split('\n')
    .filter((line) => line.startsWith('|'))
    .map((line) => /^\|\s*`([^`]+)`/.exec(line)?.[1])
    .filter((fragment): fragment is string => Boolean(fragment))
}

describe('README troubleshooting table', () => {
  const fragments = loggedFragments(),
    source = sourceText()

  it('lists log messages', () => {
    expect(fragments.length).toBeGreaterThan(5)
  })

  it.each(fragments)('"%s" still appears in the source', (fragment) => {
    expect(source).toContain(fragment)
  })
})
