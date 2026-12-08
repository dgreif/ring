import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { setFfmpegPath } from 'ring-client-api/ffmpeg'
import { CameraSource } from '../camera-source.ts'
import { captureSnapshot, PersistentLiveStream } from '../live-stream.ts'
import { fakeCamera, hasFfmpeg } from './fake-ring-call.ts'
import './harness.ts'

function mockSnapshotCamera(getSnapshot: () => Promise<Buffer>) {
  return {
    name: 'Side',
    isOffline: false,
    snapshotsAreBlocked: false,
    hasSnapshotWithinLifetime: false,
    snapshotLifeTime: 10000,
    getSnapshot: vi.fn(getSnapshot),
  } as any
}

function requestSnapshot(source: CameraSource) {
  return new Promise<{ error?: any; image?: Buffer }>((resolve) =>
    source.handleSnapshotRequest(
      { width: 640, height: 360 } as any,
      (error, image) => resolve({ error, image }),
    ),
  )
}

describe('snapshots', () => {
  it('serves the last good snapshot when Ring fails, instead of an error', async () => {
    const good = Buffer.from('good jpeg'),
      camera = mockSnapshotCamera(() => Promise.resolve(good)),
      source = new CameraSource(camera)

    await source.loadSnapshot()
    expect((await requestSnapshot(source)).image).toEqual(good)

    camera.getSnapshot.mockImplementation(() =>
      Promise.reject(new Error('Snapshot failed to refresh after 15 seconds')),
    )
    await source.loadSnapshot()

    const { error, image } = await requestSnapshot(source)
    expect(error).toBeUndefined()
    expect(image).toEqual(good)
  })

  it('still reports an error before any snapshot has loaded', async () => {
    const camera = mockSnapshotCamera(() => new Promise(() => undefined)),
      { error } = await requestSnapshot(new CameraSource(camera))
    expect(error?.message).toBe('No Snapshot Cached')
  })
})

describe.skipIf(!hasFfmpeg)('snapshots from the open stream', () => {
  let persistentStream: PersistentLiveStream | undefined

  beforeAll(() => {
    setFfmpegPath('ffmpeg')
  })

  afterEach(() => {
    persistentStream?.release('test')
    persistentStream = undefined
  })

  it('captures a jpeg from a call', async () => {
    const camera = fakeCamera(),
      session = await camera.startLiveCall()

    try {
      const jpeg = await captureSnapshot(session)
      expect(jpeg.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]))
      expect(jpeg.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]))
      // the call stays open for its other users
      expect(session.hasEnded ?? false).toBe(false)
    } finally {
      session.stop()
    }
  }, 20000)

  it('uses the open stream instead of asking Ring', async () => {
    const camera = Object.assign(fakeCamera(), {
      isOffline: false,
      snapshotsAreBlocked: false,
      hasSnapshotWithinLifetime: false,
      snapshotLifeTime: 10000,
      getSnapshot: vi.fn(() => Promise.reject(new Error('Ring failed'))),
    })
    persistentStream = new PersistentLiveStream(camera)
    persistentStream.acquire('test')
    await vi.waitFor(() => expect(persistentStream!.session).toBeDefined())

    const source = new CameraSource(camera, { persistentStream })
    await source.loadSnapshot()

    const { image } = await requestSnapshot(source)
    expect(image?.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]))
    expect(camera.getSnapshot).not.toHaveBeenCalled()
  }, 20000)
})
