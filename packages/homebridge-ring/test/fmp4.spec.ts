import { describe, expect, it } from 'vitest'
import { Fmp4Segmenter, FragmentTimeRebaser, Mp4BoxParser } from '../fmp4.ts'
import type { Fmp4Fragment } from '../fmp4.ts'
import { selectPrebuffer } from '../camera-recording.ts'

function box(type: string, ...payload: Buffer[]) {
  const body = Buffer.concat(payload),
    header = Buffer.alloc(8)
  header.writeUInt32BE(body.length + 8, 0)
  header.write(type, 4, 'ascii')
  return Buffer.concat([header, body])
}

function fullBox(type: string, version: number, ...payload: Buffer[]) {
  return box(type, Buffer.from([version, 0, 0, 0]), ...payload)
}

function uint32(value: number) {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(value)
  return b
}

function uint64(value: bigint) {
  const b = Buffer.alloc(8)
  b.writeBigUInt64BE(value)
  return b
}

function fragment(sequence: number, tracks: [number, bigint][]) {
  return Buffer.concat([
    box(
      'moof',
      fullBox('mfhd', 0, uint32(sequence)),
      ...tracks.map(([trackId, time]) =>
        box(
          'traf',
          fullBox('tfhd', 0, uint32(trackId)),
          fullBox('tfdt', 1, uint64(time)),
        ),
      ),
    ),
    box('mdat', Buffer.from('frame data')),
  ])
}

function readTimes(data: Buffer) {
  // the synthetic layout is fixed, so read the fields by searching for boxes
  const times: Record<number, bigint> = {}
  let index = 0
  while ((index = data.indexOf('tfhd', index)) !== -1) {
    const trackId = data.readUInt32BE(index + 8),
      tfdt = data.indexOf('tfdt', index)
    times[trackId] = data.readBigUInt64BE(tfdt + 8)
    index = tfdt
  }
  return {
    sequence: data.readUInt32BE(data.indexOf('mfhd') + 8),
    times,
  }
}

describe('Mp4BoxParser', () => {
  it('splits boxes that arrive in arbitrary chunks', () => {
    const stream = Buffer.concat([
        box('ftyp', Buffer.from('isom')),
        box('moov', Buffer.alloc(100, 1)),
        box('moof', Buffer.alloc(20, 2)),
        box('mdat', Buffer.alloc(3000, 3)),
      ]),
      parser = new Mp4BoxParser(),
      types: string[] = []

    for (let offset = 0; offset < stream.length; offset += 7) {
      parser
        .push(stream.subarray(offset, offset + 7))
        .forEach((b) => types.push(b.type))
    }

    expect(types).toEqual(['ftyp', 'moov', 'moof', 'mdat'])
  })

  it('reads 64 bit box sizes', () => {
    const body = Buffer.alloc(10, 9),
      header = Buffer.alloc(16)
    header.writeUInt32BE(1, 0)
    header.write('mdat', 4, 'ascii')
    header.writeBigUInt64BE(BigInt(body.length + 16), 8)

    const boxes = new Mp4BoxParser().push(Buffer.concat([header, body]))
    expect(boxes).toHaveLength(1)
    expect(boxes[0].data.length).toBe(26)
  })
})

describe('Fmp4Segmenter', () => {
  it('emits the init segment once, then one moof + mdat per fragment', () => {
    const inits: Buffer[] = [],
      fragments: Fmp4Fragment[] = [],
      segmenter = new Fmp4Segmenter(
        (init) => inits.push(init),
        (f) => fragments.push(f),
      ),
      ftyp = box('ftyp', Buffer.from('isom')),
      moov = box('moov', Buffer.alloc(10))

    segmenter.push(
      Buffer.concat([
        ftyp,
        moov,
        fragment(1, [[1, 0n]]),
        fragment(2, [[1, 9000n]]),
      ]),
    )

    expect(inits).toEqual([Buffer.concat([ftyp, moov])])
    expect(fragments).toHaveLength(2)
    expect(fragments[0].data.toString('ascii', 4, 8)).toBe('moof')
    expect(fragments[0].data).toEqual(fragment(1, [[1, 0n]]))
  })
})

describe('FragmentTimeRebaser', () => {
  it('starts each track at zero and restarts sequence numbers', () => {
    const rebaser = new FragmentTimeRebaser(),
      first = readTimes(
        rebaser.rebase(
          fragment(41, [
            [1, 900000n],
            [2, 480000n],
          ]),
        ),
      ),
      second = readTimes(
        rebaser.rebase(
          fragment(42, [
            [1, 990000n],
            [2, 528000n],
          ]),
        ),
      )

    expect(first).toEqual({ sequence: 1, times: { 1: 0n, 2: 0n } })
    expect(second).toEqual({
      sequence: 2,
      times: { 1: 90000n, 2: 48000n },
    })
  })

  it('does not modify the source fragment', () => {
    const source = fragment(5, [[1, 1000n]]),
      copy = Buffer.from(source)
    new FragmentTimeRebaser().rebase(source)
    expect(source).toEqual(copy)
  })
})

describe('selectPrebuffer', () => {
  const at = (receivedAt: number) => ({ data: Buffer.alloc(0), receivedAt })

  it('starts with the fragment that covers the start of the window', () => {
    // fragments end at these times; the one ending at 7000 started at 5000
    const fragments = [at(3000), at(5000), at(7000), at(9000), at(10000)]
    expect(selectPrebuffer(fragments, 4000, 10000)).toEqual([
      at(7000),
      at(9000),
      at(10000),
    ])
  })

  it('returns everything when the buffer is shorter than the window', () => {
    const fragments = [at(9000), at(10000)]
    expect(selectPrebuffer(fragments, 4000, 10000)).toEqual(fragments)
  })

  it('handles an empty buffer', () => {
    expect(selectPrebuffer([], 4000, 10000)).toEqual([])
  })
})
