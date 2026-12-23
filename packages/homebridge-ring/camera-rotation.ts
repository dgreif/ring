import { spawn } from 'node:child_process'
import { defaultFfmpegPath } from '@homebridge/camera-utils'
import { getFfmpegPath } from 'ring-client-api/ffmpeg'
import { logError } from 'ring-client-api/util'
import type { RingPlatformConfig } from './config.ts'

const supportedRotations = [90, 180, 270] as const,
  rotationFilters: Record<CameraRotation, string> = {
    90: 'transpose=clock',
    180: 'hflip,vflip',
    270: 'transpose=cclock',
  }

export type CameraRotation = (typeof supportedRotations)[number]

export interface CameraRotationConfig {
  deviceId: string
  rotation: number
}

/**
 * Finds the clockwise rotation configured for a camera, matched by the same
 * device id that is logged at startup and used for `hideDeviceIds`
 */
export function getCameraRotation(
  config: Pick<RingPlatformConfig, 'cameraRotations'>,
  deviceId: string,
): CameraRotation | undefined {
  const entry = config.cameraRotations?.find(
    (cameraRotation) => cameraRotation?.deviceId === deviceId,
  )

  if (!entry) {
    return undefined
  }

  const rotation = Number(entry.rotation)

  if (!rotation) {
    return undefined
  }

  if (!supportedRotations.includes(rotation as CameraRotation)) {
    logError(
      `Ignoring camera rotation of ${entry.rotation} for device ${deviceId}.  Supported values are ${supportedRotations.join(', ')}`,
    )
    return undefined
  }

  return rotation as CameraRotation
}

export function getRotationFilter(rotation: CameraRotation) {
  return rotationFilters[rotation]
}

/**
 * Re-encodes a jpeg snapshot with the given clockwise rotation applied
 */
export function rotateSnapshot(snapshot: Buffer, rotation: CameraRotation) {
  return new Promise<Buffer>((resolve, reject) => {
    const ff = spawn(getFfmpegPath() || defaultFfmpegPath, [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'image2pipe',
        '-i',
        'pipe:',
        '-vf',
        getRotationFilter(rotation),
        '-frames:v',
        '1',
        '-q:v',
        '2',
        '-f',
        'image2',
        '-vcodec',
        'mjpeg',
        'pipe:',
      ]),
      output: Buffer[] = [],
      errors: Buffer[] = []

    ff.stdout.on('data', (data: Buffer) => output.push(data))
    ff.stderr.on('data', (data: Buffer) => errors.push(data))
    ff.on('error', reject)
    ff.on('close', (code) => {
      if (code === 0 && output.length) {
        resolve(Buffer.concat(output))
        return
      }

      reject(
        new Error(
          `ffmpeg exited with code ${code} while rotating snapshot: ${Buffer.concat(errors).toString().trim()}`,
        ),
      )
    })
    // ffmpeg may exit before reading all input, which is reported on close
    ff.stdin.on('error', () => null)
    ff.stdin.end(snapshot)
  })
}
