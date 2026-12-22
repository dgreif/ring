import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { RingDeviceType } from 'ring-client-api'

const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8'),
  start = '<!-- device-types-table:start -->',
  end = '<!-- device-types-table:end -->',
  table = readme.slice(readme.indexOf(start), readme.indexOf(end)),
  listedValues = [...table.matchAll(/\|[^|\n]*\|\s*`([^`]+)`\s*\|/g)].map(
    (match) => match[1],
  )

describe('README onlyDeviceTypes table', () => {
  it('has the table markers and some rows', () => {
    expect(readme).toContain(start)
    expect(readme).toContain(end)
    expect(listedValues.length).toBeGreaterThan(10)
  })

  it('only lists values that exist in RingDeviceType', () => {
    const known = new Set<string>(Object.values(RingDeviceType)),
      unknown = listedValues.filter((value) => !known.has(value))
    expect(unknown).toEqual([])
  })

  it('does not list a value twice', () => {
    expect(new Set(listedValues).size).toBe(listedValues.length)
  })
})
