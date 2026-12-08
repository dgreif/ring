/**
 * Motion detection from the camera's own video, for setups where Ring's
 * motion push notifications do not arrive (or arrive too late for HomeKit
 * Secure Video). Runs on the always-on stream: ffmpeg decodes only the key
 * frames, about one per second, into small grayscale images, and consecutive
 * images are compared. Decoding every frame of several 1080p streams is too
 * much for a Raspberry Pi; key frames alone cost a small fraction of that.
 */
import { logDebug, logError, logInfo } from 'ring-client-api/util'
import type { StreamingSession } from 'ring-client-api/streaming/streaming-session'
import { BehaviorSubject, distinctUntilChanged } from 'rxjs'
import type { Subscription } from 'rxjs'
import { StreamLease } from './live-stream.ts'
import type { PersistentLiveStream } from './live-stream.ts'

export type MotionSensitivityName = 'low' | 'medium' | 'high'

export interface MotionSensitivity {
  /** How much a pixel (0-255) must change to count as changed */
  pixelThreshold: number
  /** Fraction of the image that must change for a frame to show motion */
  areaThreshold: number
}

export const motionSensitivities: Record<
  MotionSensitivityName,
  MotionSensitivity
> = {
  low: { pixelThreshold: 30, areaThreshold: 0.025 },
  medium: { pixelThreshold: 25, areaThreshold: 0.008 },
  high: { pixelThreshold: 18, areaThreshold: 0.003 },
}

export function getMotionSensitivity(name: string | undefined) {
  return (
    motionSensitivities[name as MotionSensitivityName] ??
    motionSensitivities.medium
  )
}

/**
 * Fraction of pixels that changed by more than `pixelThreshold` between two
 * grayscale frames. A change in overall brightness (auto exposure, a light
 * turning on) is subtracted first, so it does not count as motion.
 */
export function changedFraction(
  previous: Uint8Array,
  current: Uint8Array,
  pixelThreshold: number,
) {
  const length = Math.min(previous.length, current.length)
  if (length === 0) {
    return 0
  }

  let previousSum = 0,
    currentSum = 0
  for (let i = 0; i < length; i++) {
    previousSum += previous[i]
    currentSum += current[i]
  }

  const brightnessShift = (currentSum - previousSum) / length
  let changed = 0
  for (let i = 0; i < length; i++) {
    if (Math.abs(current[i] - previous[i] - brightnessShift) > pixelThreshold) {
      changed++
    }
  }

  return changed / length
}

export interface FrameResult {
  /** Fraction of the image that changed since the previous frame */
  changed: number
  /** True when this frame confirms motion */
  motion: boolean
}

/** Decides from a series of frames whether there is motion */
export class MotionAnalyzer {
  private previous?: Uint8Array
  private consecutive = 0
  private readonly sensitivity
  private readonly triggerFrames
  private readonly lightingChange

  constructor(
    sensitivity: MotionSensitivity,
    {
      triggerFrames = 2,
      // more change than this is a lighting change (IR switch, floodlight)
      lightingChange = 0.6,
    } = {},
  ) {
    this.sensitivity = sensitivity
    this.triggerFrames = triggerFrames
    this.lightingChange = lightingChange
  }

  push(frame: Uint8Array): FrameResult {
    const { previous } = this
    this.previous = frame

    if (!previous) {
      return { changed: 0, motion: false }
    }

    const changed = changedFraction(
      previous,
      frame,
      this.sensitivity.pixelThreshold,
    )

    if (
      changed < this.sensitivity.areaThreshold ||
      changed > this.lightingChange
    ) {
      this.consecutive = 0
      return { changed, motion: false }
    }

    this.consecutive++
    return { changed, motion: this.consecutive >= this.triggerFrames }
  }

  /** Forget the previous frame, for a new stream */
  reset() {
    this.previous = undefined
    this.consecutive = 0
  }
}

/** Collects whole frames from a raw video byte stream */
export class RawFrameReader {
  private pending: Buffer = Buffer.alloc(0)
  private readonly frameSize
  private readonly onFrame

  constructor(frameSize: number, onFrame: (frame: Buffer) => void) {
    this.frameSize = frameSize
    this.onFrame = onFrame
  }

  push(chunk: Buffer) {
    this.pending =
      this.pending.length > 0 ? Buffer.concat([this.pending, chunk]) : chunk

    let offset = 0
    while (this.pending.length - offset >= this.frameSize) {
      this.onFrame(this.pending.subarray(offset, offset + this.frameSize))
      offset += this.frameSize
    }
    this.pending = Buffer.from(this.pending.subarray(offset))
  }
}

function formatPercent(fraction: number) {
  return `${(fraction * 100).toFixed(1)}%`
}

const consumerName = 'motion-detection',
  restartDelayMs = 5000,
  startupGraceMs = 5000

export interface LocalMotionDetectorOptions {
  /**
   * Ask the camera for a key frame when none has arrived for this long, so
   * that a camera with a long key frame interval is still checked this often
   */
  keyFrameIntervalMs?: number
  width?: number
  height?: number
  /** How long motion stays on after the last frame that showed motion */
  holdMs?: number
  triggerFrames?: number
}

/**
 * Keeps the camera's always-on stream open and reports motion found in its
 * video on `onMotion`.
 */
export class LocalMotionDetector {
  readonly onMotion
  private readonly motion = new BehaviorSubject(false)
  private readonly persistentStream
  private readonly cameraName
  private readonly analyzer
  private readonly keyFrameIntervalMs
  private readonly width
  private readonly height
  private readonly holdMs
  private sessionSubscription?: Subscription
  private lease?: StreamLease
  private holdTimer?: ReturnType<typeof setTimeout>
  private restartTimer?: ReturnType<typeof setTimeout>
  private keyFrameTimer?: ReturnType<typeof setInterval>
  private lastFrameAt = 0
  private peakChange = 0
  private running = false

  constructor(
    persistentStream: PersistentLiveStream,
    cameraName: string,
    sensitivity: MotionSensitivity,
    {
      keyFrameIntervalMs = 1000,
      width = 160,
      height = 90,
      holdMs = 20000,
      triggerFrames = 2,
    }: LocalMotionDetectorOptions = {},
  ) {
    this.persistentStream = persistentStream
    this.cameraName = cameraName
    this.analyzer = new MotionAnalyzer(sensitivity, { triggerFrames })
    this.keyFrameIntervalMs = keyFrameIntervalMs
    this.width = width
    this.height = height
    this.holdMs = holdMs
    this.onMotion = this.motion.pipe(distinctUntilChanged())
  }

  get isMotionDetected() {
    return this.motion.value
  }

  start() {
    if (this.running) {
      return
    }
    this.running = true

    logInfo(`Starting motion detection from video for ${this.cameraName}`)
    this.persistentStream.acquire(consumerName)
    this.sessionSubscription = this.persistentStream.onSessionChange.subscribe(
      (session) => this.analyze(session),
    )
  }

  stop() {
    if (!this.running) {
      return
    }
    this.running = false

    this.sessionSubscription?.unsubscribe()
    this.sessionSubscription = undefined
    this.stopAnalyzing()
    this.persistentStream.release(consumerName)
    clearTimeout(this.holdTimer)
    this.holdTimer = undefined
    this.motion.next(false)
  }

  private stopAnalyzing() {
    clearTimeout(this.restartTimer)
    this.restartTimer = undefined
    clearInterval(this.keyFrameTimer)
    this.keyFrameTimer = undefined
    this.lease?.stop()
    this.lease = undefined
  }

  private analyze(session: StreamingSession | undefined) {
    this.stopAnalyzing()
    this.analyzer.reset()

    if (!session || !this.running) {
      return
    }

    const lease = new StreamLease(session, false),
      reader = new RawFrameReader(this.width * this.height, (frame) => {
        this.lastFrameAt = Date.now()
        this.onFrame(frame)
      })
    this.lease = lease
    // ffmpeg spends its first seconds reading the stream, and starting it
    // already asks for a key frame
    this.lastFrameAt = Date.now() + startupGraceMs

    // each decoded frame is a key frame. Ask for one when the camera has not
    // sent one recently
    this.keyFrameTimer = setInterval(() => {
      if (Date.now() - this.lastFrameAt >= this.keyFrameIntervalMs) {
        lease.requestKeyFrame()
      }
    }, this.keyFrameIntervalMs)

    lease
      .startTranscoding({
        // decoding is the expensive part: decode key frames only, and skip
        // work that only improves the picture, since the frames are shrunk
        // to a few thousand pixels
        input: [
          '-skip_frame',
          'nokey',
          '-skip_loop_filter',
          'all',
          '-flags2',
          'fast',
        ],
        audio: ['-an'],
        video: [
          // one output image per decoded key frame, never duplicated
          '-fps_mode',
          'passthrough',
          '-vf',
          `scale=${this.width}:${this.height}:flags=area,format=gray`,
        ],
        output: ['-f', 'rawvideo', 'pipe:1'],
        stdoutCallback: (data) => reader.push(data),
      })
      .then((handle) => {
        if (!handle) {
          return
        }

        lease.addSubscriptions(
          handle.onExit.subscribe(() => {
            if (this.lease !== lease || lease.hasEnded || !this.running) {
              return
            }

            // ffmpeg stopped while the call is still open; try again
            logDebug(
              `Motion detection for ${this.cameraName} stopped, restarting in ${
                restartDelayMs / 1000
              }s`,
            )
            this.restartTimer = setTimeout(() => {
              this.restartTimer = undefined
              if (this.lease === lease && !lease.hasEnded) {
                this.analyze(session)
              }
            }, restartDelayMs)
          }),
        )
      })
      .catch((e: unknown) => {
        logError(`Motion detection failed to start for ${this.cameraName}`)
        logError(e)
      })
  }

  private onFrame(frame: Buffer) {
    const { changed, motion } = this.analyzer.push(frame)

    if (!motion) {
      return
    }

    this.peakChange = Math.max(this.peakChange, changed)
    clearTimeout(this.holdTimer)
    this.holdTimer = setTimeout(() => {
      this.holdTimer = undefined
      logDebug(
        `Motion ended for ${this.cameraName} (peak ${formatPercent(
          this.peakChange,
        )} of the image changed)`,
      )
      this.peakChange = 0
      this.motion.next(false)
    }, this.holdMs)

    if (!this.motion.value) {
      logInfo(
        `${this.cameraName} Detected Motion in video (${formatPercent(
          changed,
        )} of the image changed)`,
      )
      this.motion.next(true)
    }
  }
}
