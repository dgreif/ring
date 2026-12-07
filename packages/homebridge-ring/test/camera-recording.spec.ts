/**
 * Drives the HomeKit Secure Video pipeline with real H.264 + Opus RTP from a
 * local ffmpeg, standing in for a Ring camera's WebRTC call. Proves that
 * Ring-shaped RTP becomes a valid fragmented mp4 recording for HomeKit.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { setFfmpegPath } from 'ring-client-api/ffmpeg'
import type { RecordingPacket } from 'homebridge'
import { hap } from './harness.ts'
import {
  getRecordingOptions,
  RingRecordingDelegate,
} from '../camera-recording.ts'
import { PersistentLiveStream } from '../live-stream.ts'
import { fakeCamera, hasFfmpeg } from './fake-ring-call.ts'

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
    samplerate: hap.AudioRecordingSamplerate.KHZ_32,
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
    'stream=codec_name,codec_type,sample_rate,level:format=duration',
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

describe('HomeKit Secure Video recording options', () => {
  it('offers only the H.264 format the copied Ring video is labeled with', () => {
    const { parameters } = getRecordingOptions().video
    expect(parameters.profiles).toEqual([hap.H264Profile.HIGH])
    expect(parameters.levels).toEqual([hap.H264Level.LEVEL4_0])
  })
})

/** pids of this process's ffmpeg children writing fragmented mp4 */
function recordingFfmpegPids() {
  return execFileSync('ps', ['-o', 'pid=,ppid=,command=', '-A'])
    .toString()
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(
      ([, ppid, ...command]) =>
        Number(ppid) === process.pid &&
        command.join(' ').includes('frag_keyframe'),
    )
    .map(([pid]) => Number(pid))
}

function isRunning(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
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
        // relabeled to level 4.0, the only level offered to HomeKit
        expect.objectContaining({
          codec_type: 'video',
          codec_name: 'h264',
          level: 40,
        }),
        expect.objectContaining({
          codec_type: 'audio',
          codec_name: 'aac',
          sample_rate: '32000',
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

  it('stops the recording ffmpeg when Ring ends the always-on call', async () => {
    // big, noisy frames with a key frame every 2 seconds, so ffmpeg holds
    // more than a pipe buffer of output when it is asked to stop
    const camera = fakeCamera(
      'testsrc2=size=640x360:rate=15,noise=alls=80:allf=t',
      30,
    )
    persistentStream = new PersistentLiveStream(camera)
    persistentStream.acquire('test')
    delegate = new RingRecordingDelegate(camera, persistentStream)
    delegate.updateRecordingConfiguration(configuration)
    delegate.updateRecordingActive(true)

    // let the prebuffer pipeline run partway into a fragment
    await new Promise((resolve) => setTimeout(resolve, 5000))
    const pids = recordingFfmpegPids()
    expect(pids).toHaveLength(1)

    try {
      // Ring ends always-on calls on its own (answered_timeout)
      camera.calls[0].stop()

      const deadline = Date.now() + 10000
      while (pids.some(isRunning) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      expect(pids.filter(isRunning)).toEqual([])
    } finally {
      pids.filter(isRunning).forEach((pid) => process.kill(pid, 'SIGKILL'))
    }
  }, 60000)

  it('restarts the prebuffer pipeline when ffmpeg gives up waiting for video', async () => {
    // a key frame every 10 seconds, and the fake camera ignores key frame
    // requests, so a pipeline started between key frames finds no video
    const camera = fakeCamera('testsrc=size=640x360:rate=15', 150)
    persistentStream = new PersistentLiveStream(camera)
    persistentStream.acquire('test')
    await new Promise((resolve) => setTimeout(resolve, 3000))

    delegate = new RingRecordingDelegate(camera, persistentStream)
    delegate.updateRecordingConfiguration(configuration)
    delegate.updateRecordingActive(true)

    const deadline = Date.now() + 35000
    let fragments = 0
    while (Date.now() < deadline) {
      const pipeline = (delegate as any).prebufferPipeline
      fragments = pipeline?.getPrebuffer(60000).length ?? 0
      if (fragments > 0) {
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 500))
    }

    expect(fragments).toBeGreaterThan(0)
    // the same always-on call, no new one
    expect(camera.calls).toHaveLength(1)
  }, 60000)
})
