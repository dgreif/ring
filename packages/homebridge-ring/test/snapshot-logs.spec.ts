import { describe, expect, it, vi } from 'vitest'
import { useLogger } from 'ring-client-api/util'
import { CameraSource } from '../camera-source.ts'
import './harness.ts'

function captureLogs() {
  const infos: string[] = []
  useLogger({
    logInfo: (...m: any[]) => infos.push(m.join(' ')),
    logError: () => {},
  })
  return { infos }
}

describe('CameraSource snapshot logging', () => {
  it('logs only when snapshots change between failing and working', async () => {
    const { infos } = captureLogs(),
      getSnapshot = vi.fn<(...args: any[]) => Promise<Buffer>>(),
      camera: any = {
        name: 'Garage Cam',
        snapshotLifeTime: 1000,
        getSnapshot,
      },
      source = new CameraSource(camera)

    getSnapshot.mockRejectedValue(new Error('Snapshot failed'))
    await source.loadSnapshot()
    await source.loadSnapshot()
    expect(infos).toEqual([
      'Snapshots for Garage Cam are failing: Snapshot failed',
    ])

    getSnapshot.mockResolvedValue(Buffer.from('x'))
    await source.loadSnapshot()
    await source.loadSnapshot()
    expect(infos).toEqual([
      'Snapshots for Garage Cam are failing: Snapshot failed',
      'Snapshots for Garage Cam are working again',
    ])
  })

  it('copes with a failure that has no message string', async () => {
    const { infos } = captureLogs(),
      camera: any = {
        name: 'Garage Cam',
        snapshotLifeTime: 1000,
        getSnapshot: () => Promise.reject(undefined),
      },
      source = new CameraSource(camera)

    await expect(source.loadSnapshot()).resolves.toBeUndefined()
    expect(infos).toHaveLength(1)
  })
})
