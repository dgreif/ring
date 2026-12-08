import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { setFfmpegPath } from 'ring-client-api/ffmpeg'
import {
  changedFraction,
  LocalMotionDetector,
  MotionAnalyzer,
  motionSensitivities,
  RawFrameReader,
} from '../motion-detection.ts'
import { PersistentLiveStream } from '../live-stream.ts'
import { fakeCamera, hasFfmpeg } from './fake-ring-call.ts'

const width = 16,
  height = 9

function frame(fill: number, box?: { x: number; y: number; size: number }) {
  const data = new Uint8Array(width * height).fill(fill)
  if (box) {
    for (let y = box.y; y < box.y + box.size; y++) {
      for (let x = box.x; x < box.x + box.size; x++) {
        data[y * width + x] = 255
      }
    }
  }
  return data
}

describe('changedFraction', () => {
  it('counts pixels that changed', () => {
    // a 2x2 box out of 144 pixels
    expect(
      changedFraction(frame(50), frame(50, { x: 0, y: 0, size: 2 }), 25),
    ).toBeCloseTo(4 / 144)
  })

  it('ignores a change in overall brightness', () => {
    expect(changedFraction(frame(50), frame(120), 25)).toBe(0)
  })

  it('ignores small changes such as sensor noise', () => {
    expect(changedFraction(frame(50), frame(60), 25)).toBe(0)
  })
})

describe('MotionAnalyzer', () => {
  const sensitivity = { pixelThreshold: 25, areaThreshold: 0.02 }

  it('needs motion in consecutive frames', () => {
    const analyzer = new MotionAnalyzer(sensitivity, { triggerFrames: 2 }),
      results = [
        frame(50),
        frame(50, { x: 0, y: 0, size: 3 }),
        frame(50, { x: 4, y: 0, size: 3 }),
        frame(50, { x: 8, y: 0, size: 3 }),
      ].map((f) => analyzer.push(f).motion)

    expect(results).toEqual([false, false, true, true])
  })

  it('ignores a single changed frame', () => {
    const analyzer = new MotionAnalyzer(sensitivity, { triggerFrames: 2 }),
      results = [
        frame(50),
        frame(50, { x: 0, y: 0, size: 3 }),
        frame(50, { x: 0, y: 0, size: 3 }),
        frame(50, { x: 0, y: 0, size: 3 }),
      ].map((f) => analyzer.push(f).motion)

    expect(results).toEqual([false, false, false, false])
  })

  it('ignores lighting changes that alter most of the picture', () => {
    const analyzer = new MotionAnalyzer(sensitivity, { triggerFrames: 1 }),
      dark = frame(20),
      // night vision switching: most pixels change in different directions
      switched = dark.map((_, i) => (i % 3 === 0 ? 20 : 200))

    analyzer.push(dark)
    expect(analyzer.push(switched).motion).toBe(false)
  })

  it('starts over after reset', () => {
    const analyzer = new MotionAnalyzer(sensitivity, { triggerFrames: 1 })
    analyzer.push(frame(50))
    analyzer.reset()
    expect(analyzer.push(frame(50, { x: 0, y: 0, size: 3 })).motion).toBe(false)
  })
})

describe('RawFrameReader', () => {
  it('splits a byte stream into whole frames', () => {
    const frames: number[][] = [],
      reader = new RawFrameReader(4, (f) => frames.push([...f]))

    reader.push(Buffer.from([1, 2, 3]))
    reader.push(Buffer.from([4, 5, 6, 7, 8, 9]))
    reader.push(Buffer.from([10]))

    expect(frames).toEqual([
      [1, 2, 3, 4],
      [5, 6, 7, 8],
    ])
  })
})

/**
 * A still gray scene where a white box starts moving across the picture after
 * `startSeconds` and leaves the picture after `endSeconds`.
 */
function movingBoxScene(startSeconds: number, endSeconds: number) {
  return [
    'color=c=0x606060:size=640x360:rate=15[bg]',
    'color=c=white:size=60x120:rate=15[box]',
    `[bg][box]overlay=x='(t-${startSeconds})*150':y=120:enable='between(t,${startSeconds},${endSeconds})'`,
  ].join(';')
}

describe.skipIf(!hasFfmpeg)('LocalMotionDetector', () => {
  let detector: LocalMotionDetector | undefined,
    persistentStream: PersistentLiveStream | undefined

  beforeAll(() => {
    setFfmpegPath('ffmpeg')
  })

  afterEach(() => {
    detector?.stop()
    persistentStream?.release('test')
    detector = undefined
    persistentStream = undefined
  })

  it('reports motion in the video and clears it when the scene is still', async () => {
    const camera = fakeCamera(movingBoxScene(4, 7)),
      events: { motion: boolean; at: number }[] = [],
      start = Date.now()

    persistentStream = new PersistentLiveStream(camera)
    detector = new LocalMotionDetector(
      persistentStream,
      camera.name,
      motionSensitivities.medium,
      { holdMs: 2000 },
    )
    detector.onMotion.subscribe((motion) =>
      events.push({ motion, at: Date.now() - start }),
    )
    detector.start()

    // motion while the box moves, then cleared once it has been gone 2s
    await expect
      .poll(() => events.map((e) => e.motion), {
        timeout: 20000,
        interval: 200,
      })
      .toEqual([false, true, false])

    const [, started, ended] = events
    // the box appears 4s into the stream, which takes a moment to connect
    expect(started.at).toBeGreaterThan(3500)
    expect(started.at).toBeLessThan(8000)
    expect(ended.at - started.at).toBeGreaterThan(2000)

    // one shared call
    expect(camera.calls).toHaveLength(1)
  }, 30000)

  it('asks for key frames when the camera sends them rarely', async () => {
    // a key frame every 10 seconds
    const camera = fakeCamera(movingBoxScene(1000, 1001), 150)
    persistentStream = new PersistentLiveStream(camera)
    detector = new LocalMotionDetector(
      persistentStream,
      camera.name,
      motionSensitivities.medium,
    )
    detector.start()

    // ffmpeg's startup grace is 5 seconds, then about one per second
    await new Promise((resolve) => setTimeout(resolve, 9500))
    expect(camera.calls[0].keyFrameRequests).toBeGreaterThanOrEqual(4)
    expect(camera.calls[0].keyFrameRequests).toBeLessThanOrEqual(8)
  }, 20000)

  it('does not ask for key frames when the camera sends one each second', async () => {
    const camera = fakeCamera(movingBoxScene(1000, 1001), 15)
    persistentStream = new PersistentLiveStream(camera)
    detector = new LocalMotionDetector(
      persistentStream,
      camera.name,
      motionSensitivities.medium,
      // slack for the encoder's timing
      { keyFrameIntervalMs: 1500 },
    )
    detector.start()

    await new Promise((resolve) => setTimeout(resolve, 9000))
    // only the request made when ffmpeg starts
    expect(camera.calls[0].keyFrameRequests).toBeLessThanOrEqual(2)
  }, 20000)

  it('reports nothing for a still scene', async () => {
    const camera = fakeCamera(movingBoxScene(1000, 1001))
    persistentStream = new PersistentLiveStream(camera)
    detector = new LocalMotionDetector(
      persistentStream,
      camera.name,
      motionSensitivities.high,
    )
    let motionSeen = false
    detector.onMotion.subscribe((motion) => (motionSeen ||= motion))
    detector.start()

    await new Promise((resolve) => setTimeout(resolve, 6000))
    expect(motionSeen).toBe(false)
  }, 20000)
})
