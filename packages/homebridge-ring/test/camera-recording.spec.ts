/**
 * Drives the HomeKit Secure Video pipeline with real H.264 + Opus RTP from a
 * local ffmpeg, standing in for a Ring camera's WebRTC call. Proves that
 * Ring-shaped RTP becomes a valid fragmented mp4 recording for HomeKit.
 */
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createSocket } from 'node:dgram'
import type { Socket } from 'node:dgram'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { ReplaySubject, Subject } from 'rxjs'
import { RtpPacket } from 'werift'
import { setFfmpegPath } from 'ring-client-api/ffmpeg'
import { StreamingSession } from 'ring-client-api/streaming/streaming-session'
import type { RecordingPacket } from 'homebridge'
import { hap } from './harness.ts'
import { RingRecordingDelegate } from '../camera-recording.ts'
import { PersistentLiveStream } from '../live-stream.ts'

const hasFfmpeg =
    spawnSync('ffmpeg', ['-hide_banner', '-encoders']).stdout?.includes(
      'libx264',
    ) ?? false,
  ringAnswerSdp = [
    'v=0',
    'o=- 0 0 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'c=IN IP4 127.0.0.1',
    'a=rtpmap:111 opus/48000/2',
    'm=video 9 UDP/TLS/RTP/SAVPF 96',
    'c=IN IP4 127.0.0.1',
    'a=rtpmap:96 H264/90000',
    'a=fmtp:96 packetization-mode=1;profile-level-id=42e01f',
    '',
  ].join('\r\n')

/** A stand-in for WebrtcConnection that replays RTP from a local ffmpeg */
class FakeRingCall {
  readonly onAudioRtp = new Subject<RtpPacket>()
  readonly onVideoRtp = new Subject<RtpPacket>()
  readonly onCallAnswered = new ReplaySubject<string>(1)
  readonly onCallEnded = new ReplaySubject<void>(1)
  readonly onError = new ReplaySubject<void>(1)
  private sockets: Socket[] = []
  private source?: ChildProcess

  async start() {
    const [audioPort, videoPort] = await Promise.all([
      this.listen((rtp) => this.onAudioRtp.next(rtp)),
      this.listen((rtp) => this.onVideoRtp.next(rtp)),
    ])

    this.source = spawn('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-re',
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=640x360:rate=15',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000',
      '-map',
      '0:v',
      '-c:v',
      'libx264',
      '-profile:v',
      'baseline',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'ultrafast',
      // a key frame every second, like a camera that answers PLI quickly
      '-g',
      '15',
      // send SPS/PPS in band, as Ring does
      '-bsf:v',
      'dump_extra',
      '-payload_type',
      '96',
      '-f',
      'rtp',
      `rtp://127.0.0.1:${videoPort}`,
      '-map',
      '1:a',
      '-c:a',
      'libopus',
      '-ac',
      '2',
      '-payload_type',
      '111',
      '-f',
      'rtp',
      `rtp://127.0.0.1:${audioPort}`,
    ])
    this.onCallAnswered.next(ringAnswerSdp)
  }

  private listen(onRtp: (rtp: RtpPacket) => void) {
    return new Promise<number>((resolve) => {
      const socket = createSocket('udp4')
      socket.on('message', (message) => onRtp(RtpPacket.deSerialize(message)))
      socket.bind(0, '127.0.0.1', () => resolve(socket.address().port))
      this.sockets.push(socket)
    })
  }

  requestKeyFrame() {
    // the source sends a key frame every second
  }

  activateCameraSpeaker() {
    // no speaker
  }

  sendAudioPacket() {
    // no return audio
  }

  stop() {
    this.source?.kill()
    this.sockets.forEach((socket) => socket.close())
    this.sockets = []
    this.onCallEnded.next()
  }
}

function fakeCamera() {
  const calls: FakeRingCall[] = [],
    camera: any = {
      name: 'Test Cam',
      calls,
      async startLiveCall() {
        const call = new FakeRingCall()
        calls.push(call)
        await call.start()
        return new StreamingSession(camera, call as any)
      },
    }
  return camera
}

const configuration: any = {
  prebufferLength: 4000,
  eventTriggerTypes: [],
  mediaContainerConfiguration: { type: 0, fragmentLength: 4000 },
  videoCodec: {
    type: 0,
    parameters: { profile: 0, level: 0, bitRate: 800, iFrameInterval: 4000 },
    resolution: [640, 360, 15],
  },
  audioCodec: {
    type: hap.AudioRecordingCodecType.AAC_LC,
    audioChannels: 1,
    samplerate: hap.AudioRecordingSamplerate.KHZ_16,
    bitrate: 32,
  },
}

async function record(
  delegate: RingRecordingDelegate,
  fragmentCount: number,
  onPacket?: (packet: RecordingPacket, receivedAt: number) => void,
) {
  const abort = new AbortController(),
    packets: RecordingPacket[] = []

  for await (const packet of delegate.handleRecordingStreamRequest(
    1,
    abort.signal,
  )) {
    onPacket?.(packet, Date.now())
    packets.push(packet)
    if (packets.length === fragmentCount + 1) {
      abort.abort()
      delegate.closeRecordingStream(1, 0)
    }
  }

  return packets
}

function probe(packets: RecordingPacket[]) {
  const dir = mkdtempSync(path.join(tmpdir(), 'hksv-')),
    file = path.join(dir, 'recording.mp4')
  writeFileSync(file, Buffer.concat(packets.map((p) => p.data)))

  const result = spawnSync('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'stream=codec_name,codec_type,sample_rate:format=duration',
    '-of',
    'json',
    file,
  ])
  return JSON.parse(result.stdout.toString())
}

function firstVideoDecodeTime(fragment: Buffer) {
  const tfdt = fragment.indexOf('tfdt'),
    version = fragment.readUInt8(tfdt + 4)
  return version === 1
    ? fragment.readBigUInt64BE(tfdt + 8)
    : BigInt(fragment.readUInt32BE(tfdt + 8))
}

describe.skipIf(!hasFfmpeg)('HomeKit Secure Video recording', () => {
  let delegate: RingRecordingDelegate | undefined,
    persistentStream: PersistentLiveStream | undefined

  beforeAll(() => {
    setFfmpegPath('ffmpeg')
  })

  afterEach(() => {
    delegate?.stop()
    persistentStream?.release('test')
    delegate = undefined
    persistentStream = undefined
  })

  it('records a valid fragmented mp4 from an on-demand Ring call', async () => {
    const camera = fakeCamera()
    delegate = new RingRecordingDelegate(camera)
    delegate.updateRecordingConfiguration(configuration)
    delegate.updateRecordingActive(true)

    const packets = await record(delegate, 3),
      [init, ...fragments] = packets

    expect(camera.calls).toHaveLength(1)
    expect(init.data.toString('ascii', 4, 8)).toBe('ftyp')
    expect(init.data.includes('moov')).toBe(true)
    fragments.forEach((f) => {
      expect(f.data.toString('ascii', 4, 8)).toBe('moof')
      expect(f.isLast).toBe(false)
    })
    expect(firstVideoDecodeTime(fragments[0].data)).toBe(0n)

    const { streams, format } = probe(packets)
    expect(streams).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ codec_type: 'video', codec_name: 'h264' }),
        expect.objectContaining({
          codec_type: 'audio',
          codec_name: 'aac',
          sample_rate: '16000',
        }),
      ]),
    )
    expect(Number(format.duration)).toBeGreaterThan(1.5)
  }, 60000)

  it('leaves audio out when HomeKit turns recording audio off', async () => {
    delegate = new RingRecordingDelegate(fakeCamera())
    delegate.setController({
      recordingManagement: {
        operatingModeService: {
          getCharacteristic: () => ({ value: false, on: () => undefined }),
        },
      },
    } as any)
    delegate.updateRecordingConfiguration(configuration)
    delegate.updateRecordingActive(true)

    const { streams } = probe(await record(delegate, 2))
    expect(streams.map((s: any) => s.codec_type)).toEqual(['video'])
  }, 60000)

  it('starts with prebuffered video when the always-on stream is open', async () => {
    const camera = fakeCamera()
    persistentStream = new PersistentLiveStream(camera)
    persistentStream.acquire('test')
    delegate = new RingRecordingDelegate(camera, persistentStream)
    delegate.updateRecordingConfiguration(configuration)
    delegate.updateRecordingActive(true)

    // let the prebuffer fill
    await new Promise((resolve) => setTimeout(resolve, 7000))

    const start = Date.now(),
      arrivals: number[] = [],
      packets = await record(delegate, 4, (_packet, at) =>
        arrivals.push(at - start),
      )

    // one call shared by the prebuffer, no new call for the event
    expect(camera.calls).toHaveLength(1)
    // the first fragments come from the prebuffer, without waiting for video
    expect(arrivals[2]).toBeLessThan(500)
    const { format } = probe(packets)
    expect(Number(format.duration)).toBeGreaterThan(3)
  }, 60000)
})
