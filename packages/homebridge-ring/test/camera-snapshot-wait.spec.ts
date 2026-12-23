import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CameraSource } from '../camera-source.ts'
import './harness.ts'

describe('CameraSource snapshot waiting', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  function setUp() {
    const answer = Promise.withResolvers<Buffer>(),
      source = new CameraSource({
        name: 'Front Door',
        isOffline: false,
        snapshotsAreBlocked: false,
        hasSnapshotWithinLifetime: false,
        snapshotLifeTime: 1000,
        getSnapshot: () => answer.promise,
      } as any)

    return { answer, source }
  }

  function request(source: CameraSource) {
    const callback = vi.fn()
    source.handleSnapshotRequest({} as any, callback).catch(callback)
    return callback
  }

  it('holds an event for no more than 2 seconds', async () => {
    const { source } = setUp(),
      done = vi.fn()
    source.loadSnapshotForEvent('uuid').then(done, done)

    await vi.advanceTimersByTimeAsync(2000)

    expect(done).toHaveBeenCalledWith(false)
  })

  it('gives HomeKit the event snapshot, not the older cached one', async () => {
    const { answer, source } = setUp()
    Object.assign(source, { cachedSnapshot: Buffer.from('old') })
    source.loadSnapshotForEvent('uuid').catch(vi.fn())
    const callback = request(source)

    await vi.advanceTimersByTimeAsync(500)
    expect(callback).not.toHaveBeenCalled()
    answer.resolve(Buffer.from('new'))
    await vi.advanceTimersByTimeAsync(0)

    expect(callback).toHaveBeenCalledWith(undefined, Buffer.from('new'))
  })

  it('waits for the first snapshot instead of failing at once', async () => {
    const { answer, source } = setUp(),
      callback = request(source)

    answer.resolve(Buffer.from('first'))
    await vi.advanceTimersByTimeAsync(0)

    expect(callback).toHaveBeenCalledWith(undefined, Buffer.from('first'))
  })

  it('gives up after 3 seconds and returns what it has', async () => {
    const { source } = setUp(),
      callback = request(source)

    await vi.advanceTimersByTimeAsync(3000)

    expect(callback).toHaveBeenCalledWith(expect.any(Error))
  })

  it('keeps only one expiry timer, counted from the newest snapshot', async () => {
    const getSnapshot = vi
        .fn()
        .mockResolvedValueOnce(Buffer.from('first'))
        .mockResolvedValueOnce(Buffer.from('second')),
      source = new CameraSource({
        name: 'Front Door',
        snapshotLifeTime: 1000,
        getSnapshot,
      } as any),
      cached = () => (source as any).cachedSnapshot

    await source.loadSnapshot()
    await vi.advanceTimersByTimeAsync(60_000)
    await source.loadSnapshot()

    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(120_999)
    expect(cached()).toEqual(Buffer.from('second'))
    await vi.advanceTimersByTimeAsync(1)
    expect(cached()).toBeUndefined()
  })
})
