import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as util from 'ring-client-api/util'
import { Camera } from '../camera.ts'
import { CameraSource } from '../camera-source.ts'
import {
  getCameraRotation,
  getRotationFilter,
  rotateSnapshot,
} from '../camera-rotation.ts'
import { initAccessory, mockRingCamera } from './harness.ts'
import type { RingPlatformConfig } from '../config.ts'

const snapshot = readFileSync(
  path.resolve(import.meta.dirname, '..', 'media', 'camera-offline.jpg'),
)

/** Reads the width and height from the start-of-frame segment of a jpeg */
function getJpegSize(jpeg: Buffer) {
  let offset = 2

  while (offset < jpeg.length) {
    const marker = jpeg[offset + 1],
      segmentLength = jpeg.readUInt16BE(offset + 2)

    if (marker >= 0xc0 && marker <= 0xc3) {
      return {
        height: jpeg.readUInt16BE(offset + 5),
        width: jpeg.readUInt16BE(offset + 7),
      }
    }

    offset += 2 + segmentLength
  }

  throw new Error('No start-of-frame segment found')
}

function snapshotCamera() {
  return {
    name: 'Front Door',
    isOffline: false,
    snapshotsAreBlocked: false,
    hasSnapshotWithinLifetime: true,
  }
}

function requestSnapshot(source: CameraSource) {
  return new Promise<Buffer>((resolve, reject) => {
    source
      .handleSnapshotRequest({ width: 640, height: 360 }, (error, buffer) =>
        error || !buffer ? reject(error) : resolve(buffer),
      )
      .catch(reject)
  })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('getCameraRotation', () => {
  it('finds the rotation configured for a device id', () => {
    const config = {
      cameraRotations: [
        { deviceId: 'camera-a', rotation: 90 },
        { deviceId: 'camera-b', rotation: 270 },
      ],
    }

    expect(getCameraRotation(config, 'camera-a')).toBe(90)
    expect(getCameraRotation(config, 'camera-b')).toBe(270)
    expect(getCameraRotation(config, 'camera-c')).toBeUndefined()
    expect(getCameraRotation({}, 'camera-a')).toBeUndefined()
  })

  it('treats a rotation of 0 as no rotation', () => {
    const logError = vi.spyOn(util, 'logError').mockImplementation(() => {})

    expect(
      getCameraRotation(
        { cameraRotations: [{ deviceId: 'camera-a', rotation: 0 }] },
        'camera-a',
      ),
    ).toBeUndefined()
    expect(logError).not.toHaveBeenCalled()
  })

  it('ignores and logs unsupported rotations', () => {
    const logError = vi.spyOn(util, 'logError').mockImplementation(() => {})

    expect(
      getCameraRotation(
        { cameraRotations: [{ deviceId: 'camera-a', rotation: 45 }] },
        'camera-a',
      ),
    ).toBeUndefined()
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining('Ignoring camera rotation of 45'),
    )
  })
})

describe('getRotationFilter', () => {
  it('maps clockwise degrees to ffmpeg filters', () => {
    expect(getRotationFilter(90)).toBe('transpose=clock')
    expect(getRotationFilter(180)).toBe('hflip,vflip')
    expect(getRotationFilter(270)).toBe('transpose=cclock')
  })
})

describe('rotateSnapshot', () => {
  it('swaps width and height for quarter turns only', async () => {
    const original = getJpegSize(snapshot),
      [quarter, half, threeQuarter] = await Promise.all(
        ([90, 180, 270] as const).map((rotation) =>
          rotateSnapshot(snapshot, rotation),
        ),
      )

    expect(original.width).not.toBe(original.height)
    expect(getJpegSize(quarter)).toEqual({
      width: original.height,
      height: original.width,
    })
    expect(getJpegSize(half)).toEqual(original)
    expect(getJpegSize(threeQuarter)).toEqual({
      width: original.height,
      height: original.width,
    })
  })

  it('rejects when the snapshot can not be decoded', async () => {
    await expect(rotateSnapshot(Buffer.from('not a jpeg'), 90)).rejects.toThrow(
      'rotating snapshot',
    )
  })
})

describe('CameraSource snapshots', () => {
  it('serves the snapshot untouched without a rotation', async () => {
    const source = new CameraSource(snapshotCamera() as any)
    ;(source as any).cachedSnapshot = snapshot

    expect(await requestSnapshot(source)).toBe(snapshot)
  })

  it('rotates a cached snapshot once and reuses the result', async () => {
    const source = new CameraSource(snapshotCamera() as any, 90),
      original = getJpegSize(snapshot)
    ;(source as any).cachedSnapshot = snapshot

    const rotated = await requestSnapshot(source)

    expect(getJpegSize(rotated)).toEqual({
      width: original.height,
      height: original.width,
    })
    expect(await requestSnapshot(source)).toBe(rotated)
  })

  it('falls back to the original snapshot if rotating fails', async () => {
    const logError = vi.spyOn(util, 'logError').mockImplementation(() => {}),
      source = new CameraSource(snapshotCamera() as any, 90),
      invalidSnapshot = Buffer.from('not a jpeg')
    ;(source as any).cachedSnapshot = invalidSnapshot

    expect(await requestSnapshot(source)).toBe(invalidSnapshot)
    expect(logError).toHaveBeenCalledWith(
      'Failed to rotate snapshot for Front Door',
    )
  })
})

describe('Camera rotation config', () => {
  it('applies the rotation configured for the accessory id', () => {
    const { platformAccessory } = initAccessory(
        Camera,
        mockRingCamera(),
        'Garage Cam',
        'camera-rotation-1',
      ),
      config = {
        cameraRotations: [{ deviceId: platformAccessory.UUID, rotation: 270 }],
      } as RingPlatformConfig,
      rotated = initAccessory(
        Camera,
        mockRingCamera(),
        'Garage Cam',
        'camera-rotation-1',
        config,
      ),
      other = initAccessory(
        Camera,
        mockRingCamera(),
        'Side Cam',
        'camera-rotation-2',
        config,
      )

    expect((rotated.accessory as any).cameraSource.rotation).toBe(270)
    expect((other.accessory as any).cameraSource.rotation).toBeUndefined()
  })
})
