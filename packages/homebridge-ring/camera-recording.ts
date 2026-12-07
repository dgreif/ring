import type { RingCamera } from 'ring-client-api'
import type {
  CameraController,
  CameraRecordingConfiguration,
  CameraRecordingDelegate,
  CameraRecordingOptions,
  HDSProtocolSpecificErrorReason,
  RecordingPacket,
} from 'homebridge'
import { createWriteStream, existsSync, type WriteStream } from 'node:fs'
import { join } from 'node:path'
import { logDebug, logError, logInfo } from 'ring-client-api/util'
import type { Subscription } from 'rxjs'
import { ReplaySubject, Subject } from 'rxjs'
import { hap } from './hap.ts'
import type { Fmp4Fragment } from './fmp4.ts'
import { Fmp4Segmenter, FragmentTimeRebaser } from './fmp4.ts'
import type { PersistentLiveStream } from './live-stream.ts'
import { StreamLease } from './live-stream.ts'

/** HomeKit's minimum, and the length of video kept before each event */
export const prebufferLengthMs = 4000
const fragmentLengthMs = 4000,
  // how long to wait for the first video from Ring before giving up
  initTimeoutMs = 20000,
  // HomeKit closes recordings itself once motion ends. This is a safety net.
  maxRecordingMs = 5 * 60 * 1000,
  // keep an on-demand call open this long after a recording, for the next event
  onDemandIdleMs = 30000,
  // extra fragments kept beyond the prebuffer, in case fragments are long
  prebufferSlackMs = 8000,
  // wait before starting the prebuffer pipeline again after ffmpeg exits
  prebufferRetryMs = 2000

let recordingDumpDir: string | undefined

/**
 * For troubleshooting: when `dir` exists, each HKSV recording is also saved
 * there as an mp4, exactly as it is sent to HomeKit.
 */
export function setRecordingDumpDir(dir: string) {
  recordingDumpDir = dir
}

function openRecordingDump(cameraName: string, streamId: number) {
  if (!recordingDumpDir || !existsSync(recordingDumpDir)) {
    return undefined
  }

  const time = new Date().toISOString().replace(/[:.]/g, '-'),
    name = `${cameraName.replace(/[^\w-]+/g, '_')}-${time}-${streamId}.mp4`,
    stream = createWriteStream(join(recordingDumpDir, name))
  stream.on('error', logError)
  return stream
}

export function getRecordingOptions(): CameraRecordingOptions {
  const { H264Profile, H264Level, AudioRecordingSamplerate } = hap

  return {
    prebufferLength: prebufferLengthMs,
    mediaContainerConfiguration: [
      {
        type: hap.MediaContainerType.FRAGMENTED_MP4,
        fragmentLength: fragmentLengthMs,
      },
    ],
    video: {
      type: hap.VideoCodecType.H264,
      parameters: {
        // Ring's video is copied, not encoded, so offer only what Ring sends:
        // High profile. Ring marks it level 4.1, which HomeKit can't select;
        // the pipeline relabels it 4.0 (see videoArgs).
        profiles: [H264Profile.HIGH],
        levels: [H264Level.LEVEL4_0],
      },
      // the sizes HAP-NodeJS's own HKSV example offers; HomeKit picks one,
      // but Ring's video is copied at its own size either way
      resolutions: [
        [320, 180, 30],
        [320, 240, 15],
        [320, 240, 30],
        [480, 270, 30],
        [480, 360, 30],
        [640, 360, 30],
        [640, 480, 30],
        [1280, 720, 30],
        [1280, 960, 30],
        [1920, 1080, 30],
        [1600, 1200, 30],
      ],
    },
    audio: {
      codecs: [
        {
          type: hap.AudioRecordingCodecType.AAC_LC,
          audioChannels: 1,
          bitrateMode: hap.AudioBitrate.VARIABLE,
          samplerate: [
            AudioRecordingSamplerate.KHZ_32,
            AudioRecordingSamplerate.KHZ_44_1,
            AudioRecordingSamplerate.KHZ_48,
          ],
        },
      ],
    },
  }
}

/**
 * Copy Ring's H.264 without encoding it, and mark it level 4.0 (level_idc
 * 40) so it matches the level HomeKit selected. Ring's 1080p streams say 4.1,
 * but for High profile 4.0 and 4.1 differ only in maximum bitrate (20 vs 50
 * Mbps), and Ring streams stay around 2 Mbps. Write the level as `40`: the
 * filter reads `4.0` as level_idc 4, which is not a valid level.
 */
export const videoArgs = ['-vcodec', 'copy', '-bsf:v', 'h264_metadata=level=40']

const samplerateHz = [8000, 16000, 24000, 32000, 44100, 48000]

export interface RecordingAudioSettings {
  sampleRate: number
  bitrateKbps: number
}

export function getAudioSettings(
  configuration: CameraRecordingConfiguration,
): RecordingAudioSettings {
  const { samplerate, bitrate } = configuration.audioCodec

  return {
    sampleRate: samplerateHz[samplerate] ?? 32000,
    bitrateKbps: bitrate > 0 ? bitrate : 32,
  }
}

/**
 * Pick the fragments that cover the last `lengthMs` before `now`. A fragment
 * arrives when it ends, so a fragment starts when the one before it arrived.
 */
export function selectPrebuffer(
  fragments: Fmp4Fragment[],
  lengthMs: number,
  now = Date.now(),
) {
  const cutoff = now - lengthMs
  let start = fragments.length

  while (start > 0) {
    start--
    const previous = fragments[start - 1]
    if (!previous || previous.receivedAt <= cutoff) {
      break
    }
  }

  return fragments.slice(start)
}

/**
 * Remuxes a Ring call into fragmented mp4 with ffmpeg. Video is copied, so
 * fragments follow Ring's key frames; audio is encoded to AAC for HomeKit.
 * Keeps the init segment and the last few seconds of fragments.
 */
export class RecordingPipeline {
  readonly onInit = new ReplaySubject<Buffer>(1)
  readonly onFragment = new Subject<Fmp4Fragment>()
  readonly onEnded = new ReplaySubject<void>(1)
  readonly audio
  private readonly lease
  private readonly cameraName
  private recentFragments: Fmp4Fragment[] = []
  private ended = false

  constructor(
    lease: StreamLease,
    audio: RecordingAudioSettings | false,
    cameraName: string,
  ) {
    this.lease = lease
    this.audio = audio
    this.cameraName = cameraName

    lease.addSubscriptions(lease.onCallEnded.subscribe(() => this.stop()))
  }

  async start() {
    const segmenter = new Fmp4Segmenter(
        (init) => {
          logDebug(`HKSV init segment ready for ${this.cameraName}`)
          this.onInit.next(init)
        },
        (fragment) => {
          this.recentFragments.push(fragment)
          this.recentFragments = selectPrebuffer(
            this.recentFragments,
            prebufferLengthMs + prebufferSlackMs,
          )
          this.onFragment.next(fragment)
        },
      ),
      { audio } = this,
      handle = await this.lease.startTranscoding({
        audio: audio
          ? [
              '-acodec',
              'aac',
              '-profile:a',
              'aac_low',
              '-ar',
              audio.sampleRate,
              '-ac',
              1,
              '-b:a',
              `${audio.bitrateKbps}k`,
            ]
          : ['-an'],
        video: videoArgs,
        output: [
          '-f',
          'mp4',
          '-movflags',
          'frag_keyframe+empty_moov+default_base_moof',
          'pipe:1',
        ],
        stdoutCallback: (data) => {
          try {
            segmenter.push(data)
          } catch (e) {
            logError(e)
            this.stop()
          }
        },
      })

    if (!handle) {
      this.stop()
      return
    }

    handle.onExit.subscribe(() => this.stop())
  }

  getPrebuffer(lengthMs: number) {
    return selectPrebuffer(this.recentFragments, lengthMs)
  }

  get hasEnded() {
    return this.ended
  }

  stop() {
    if (this.ended) {
      return
    }
    this.ended = true
    this.recentFragments = []
    this.lease.stop()
    this.onEnded.next()
  }
}

/** Waits for the next value from a queue fed by subscriptions */
class AsyncQueue<T> {
  private readonly items: T[] = []
  private waiting?: (item: T | undefined) => void
  private closed = false

  push(item: T) {
    if (this.closed) {
      return
    }
    if (this.waiting) {
      const resolve = this.waiting
      this.waiting = undefined
      resolve(item)
    } else {
      this.items.push(item)
    }
  }

  get isClosed() {
    return this.closed
  }

  close() {
    this.closed = true
    this.waiting?.(undefined)
    this.waiting = undefined
  }

  /** Resolves undefined once closed and drained */
  next(): Promise<T | undefined> {
    if (this.items.length > 0) {
      return Promise.resolve(this.items.shift())
    }
    if (this.closed) {
      return Promise.resolve(undefined)
    }
    return new Promise((resolve) => {
      this.waiting = resolve
    })
  }
}

const prebufferConsumer = 'hksv-prebuffer'

/**
 * HomeKit Secure Video for a Ring camera.
 *
 * With an always-on stream, a recording pipeline runs all the time while
 * recording is enabled, so each event includes the seconds before it. Without
 * one, a Ring call starts on Ring's motion event, which means recordings
 * begin a few seconds after the motion started.
 */
export class RingRecordingDelegate implements CameraRecordingDelegate {
  private readonly camera
  private readonly persistentStream
  private controller?: CameraController
  private active = false
  private configuration?: CameraRecordingConfiguration
  private prebufferPipeline?: RecordingPipeline
  private prebufferSubscription?: Subscription
  private prebufferRetryTimer?: ReturnType<typeof setTimeout>
  private onDemandPipeline?: Promise<RecordingPipeline | undefined>
  private onDemandIdleTimer?: ReturnType<typeof setTimeout>
  private readonly openStreams = new Map<number, AsyncQueue<Fmp4Fragment>>()
  private readonly streamsClosedByHomeKit = new Set<number>()

  constructor(camera: RingCamera, persistentStream?: PersistentLiveStream) {
    this.camera = camera
    this.persistentStream = persistentStream
  }

  setController(controller: CameraController) {
    this.controller = controller
    this.audioActiveCharacteristic?.on('change', () => {
      // the audio track is part of the pipeline, so rebuild it
      this.restartPrebuffer()
    })
  }

  private get audioActiveCharacteristic() {
    return this.controller?.recordingManagement?.operatingModeService.getCharacteristic(
      hap.Characteristic.RecordingAudioActive,
    )
  }

  private getAudioSettings(configuration: CameraRecordingConfiguration) {
    const audioActive = this.audioActiveCharacteristic?.value
    return audioActive === 0 || audioActive === false
      ? false
      : getAudioSettings(configuration)
  }

  updateRecordingActive(active: boolean) {
    logInfo(
      `HomeKit Secure Video ${active ? 'enabled' : 'disabled'} for ${this.camera.name}`,
    )
    this.active = active
    this.restartPrebuffer()

    if (!active) {
      this.stopOnDemandPipeline()
    }
  }

  updateRecordingConfiguration(
    configuration: CameraRecordingConfiguration | undefined,
  ) {
    logDebug(
      `HomeKit Secure Video configuration for ${this.camera.name}: ${JSON.stringify(configuration)}`,
    )
    this.configuration = configuration
    this.restartPrebuffer()
  }

  private stopPrebufferPipeline() {
    clearTimeout(this.prebufferRetryTimer)
    this.prebufferRetryTimer = undefined
    // clear it first, so its onEnded doesn't schedule a restart
    const pipeline = this.prebufferPipeline
    this.prebufferPipeline = undefined
    pipeline?.stop()
  }

  private restartPrebuffer() {
    this.prebufferSubscription?.unsubscribe()
    this.prebufferSubscription = undefined
    this.stopPrebufferPipeline()

    const { persistentStream, configuration } = this
    if (!persistentStream) {
      return
    }

    if (!this.active || !configuration) {
      persistentStream.release(prebufferConsumer)
      return
    }

    const audio = this.getAudioSettings(configuration)
    persistentStream.acquire(prebufferConsumer)
    this.prebufferSubscription = persistentStream.onSessionChange.subscribe(
      (session) => {
        this.stopPrebufferPipeline()

        if (!session) {
          return
        }

        // subscribed before any pipeline's lease, so this is set before a
        // pipeline ends because the call ended
        let callEnded = false
        this.prebufferSubscription?.add(
          session.onCallEnded.subscribe(() => {
            callEnded = true
          }),
        )

        const startPipeline = () => {
          const pipeline = new RecordingPipeline(
            new StreamLease(session, false),
            audio,
            this.camera.name,
          )
          this.prebufferPipeline = pipeline

          // ffmpeg can exit on its own while the call goes on, for example
          // when no key frame arrives in time at startup. Start it again
          // rather than going without a prebuffer until the call ends.
          pipeline.onEnded.subscribe(() => {
            if (this.prebufferPipeline !== pipeline || callEnded) {
              return
            }
            logInfo(
              `HomeKit Secure Video stream for ${this.camera.name} stopped, restarting it`,
            )
            this.prebufferRetryTimer = setTimeout(() => {
              this.prebufferRetryTimer = undefined
              if (this.prebufferPipeline === pipeline && !callEnded) {
                startPipeline()
              }
            }, prebufferRetryMs)
          })

          pipeline.start().catch((e) => {
            logError(e)
            pipeline.stop()
          })
        }

        startPipeline()
      },
    )
  }

  /**
   * Called when Ring reports motion, which is before HomeKit asks for the
   * recording. Starting the call now saves a few seconds of the event.
   */
  onMotionDetected() {
    if (!this.active || !this.configuration || this.persistentStream) {
      return
    }

    this.getOnDemandPipeline()
      .then(() => this.scheduleOnDemandIdleStop())
      .catch(logError)
  }

  private getOnDemandPipeline() {
    clearTimeout(this.onDemandIdleTimer)
    this.onDemandIdleTimer = undefined

    if (this.onDemandPipeline) {
      return this.onDemandPipeline
    }

    const configuration = this.configuration
    if (!configuration) {
      return Promise.resolve(undefined)
    }

    const audio = this.getAudioSettings(configuration),
      pipelinePromise = (async () => {
        logInfo(`Starting HomeKit Secure Video stream for ${this.camera.name}`)
        const session = await this.camera.startLiveCall(),
          pipeline = new RecordingPipeline(
            new StreamLease(session, true),
            audio,
            this.camera.name,
          )

        pipeline.onEnded.subscribe(() => {
          if (this.onDemandPipeline === pipelinePromise) {
            this.onDemandPipeline = undefined
          }
        })
        await pipeline.start()
        return pipeline
      })().catch((e: unknown) => {
        logError(
          `Failed to start HomeKit Secure Video stream for ${this.camera.name}`,
        )
        logError(e)
        if (this.onDemandPipeline === pipelinePromise) {
          this.onDemandPipeline = undefined
        }
        return undefined
      })

    this.onDemandPipeline = pipelinePromise
    return pipelinePromise
  }

  private scheduleOnDemandIdleStop() {
    clearTimeout(this.onDemandIdleTimer)
    if (this.openStreams.size > 0 || !this.onDemandPipeline) {
      return
    }

    this.onDemandIdleTimer = setTimeout(() => {
      this.onDemandIdleTimer = undefined
      if (this.openStreams.size === 0) {
        this.stopOnDemandPipeline()
      }
    }, onDemandIdleMs)
  }

  private stopOnDemandPipeline() {
    clearTimeout(this.onDemandIdleTimer)
    this.onDemandIdleTimer = undefined
    const pipelinePromise = this.onDemandPipeline
    this.onDemandPipeline = undefined
    pipelinePromise?.then((pipeline) => pipeline?.stop()).catch(logError)
  }

  async *handleRecordingStreamRequest(
    streamId: number,
    signal?: AbortSignal,
  ): AsyncGenerator<RecordingPacket> {
    const start = Date.now(),
      prebuffer = this.prebufferPipeline,
      pipeline =
        prebuffer && !prebuffer.hasEnded
          ? prebuffer
          : await this.getOnDemandPipeline()

    if (!pipeline || pipeline.hasEnded) {
      throw new Error(
        `No HomeKit Secure Video stream available for ${this.camera.name}`,
      )
    }

    logInfo(
      `HomeKit Secure Video recording started for ${this.camera.name}${
        pipeline === prebuffer ? ' (with prebuffer)' : ''
      }`,
    )

    const queue = new AsyncQueue<Fmp4Fragment>(),
      subscriptions: Subscription[] = [],
      closeQueue = () => queue.close(),
      stats = { fragments: 0, bytes: 0 }
    let dump: WriteStream | undefined

    this.openStreams.set(streamId, queue)
    signal?.addEventListener('abort', closeQueue)

    try {
      let initTimer: ReturnType<typeof setTimeout> | undefined
      const init = await new Promise<Buffer | undefined>((resolve) => {
        initTimer = setTimeout(() => resolve(undefined), initTimeoutMs)
        subscriptions.push(
          pipeline.onInit.subscribe(resolve),
          pipeline.onEnded.subscribe(() => resolve(undefined)),
        )
        signal?.addEventListener('abort', () => resolve(undefined))
      })
      clearTimeout(initTimer)

      if (signal?.aborted || queue.isClosed) {
        return
      }

      if (!init) {
        throw new Error(
          `Timed out waiting for video from ${this.camera.name} for HomeKit Secure Video`,
        )
      }

      const prebufferFragments = pipeline.getPrebuffer(
        this.configuration?.prebufferLength ?? prebufferLengthMs,
      )
      prebufferFragments.forEach((fragment) => queue.push(fragment))
      subscriptions.push(
        pipeline.onFragment.subscribe((fragment) => queue.push(fragment)),
        pipeline.onEnded.subscribe(closeQueue),
      )

      dump = openRecordingDump(this.camera.name, streamId)
      dump?.write(init)
      stats.bytes += init.length
      yield { data: init, isLast: false }

      // Hold one fragment back, so the last one can be marked isLast when the
      // stream ends from our side
      const rebaser = new FragmentTimeRebaser()
      let held = await queue.next()

      while (held) {
        const next = await queue.next(),
          tooLong = Date.now() - start > maxRecordingMs,
          isLast = !next || tooLong

        if (signal?.aborted || this.streamsClosedByHomeKit.has(streamId)) {
          return
        }

        const data = rebaser.rebase(held.data)
        stats.fragments++
        stats.bytes += data.length
        dump?.write(data)
        yield { data, isLast }

        if (isLast) {
          return
        }

        held = next
      }
    } finally {
      logInfo(
        `HomeKit Secure Video recording for ${this.camera.name} sent ${stats.fragments} fragments (${Math.round(stats.bytes / 1024)} KiB) in ${((Date.now() - start) / 1000).toFixed(1)}s${
          dump ? `, saved to ${dump.path as string}` : ''
        }`,
      )
      dump?.end()
      signal?.removeEventListener('abort', closeQueue)
      subscriptions.forEach((subscription) => subscription.unsubscribe())
      queue.close()
      this.openStreams.delete(streamId)
      this.streamsClosedByHomeKit.delete(streamId)
      this.scheduleOnDemandIdleStop()
    }
  }

  acknowledgeStream(streamId: number) {
    logDebug(
      `HomeKit acknowledged recording ${streamId} for ${this.camera.name}`,
    )
  }

  closeRecordingStream(
    streamId: number,
    reason: HDSProtocolSpecificErrorReason | undefined,
  ) {
    logInfo(
      `HomeKit Secure Video recording ended for ${this.camera.name} (reason ${reason ?? 'none'})`,
    )
    const queue = this.openStreams.get(streamId)
    if (queue) {
      this.streamsClosedByHomeKit.add(streamId)
      queue.close()
    }
  }

  stop() {
    this.active = false
    this.restartPrebuffer()
    this.stopOnDemandPipeline()
  }
}
