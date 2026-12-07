/**
 * A stand-in for a Ring camera's WebRTC call: a local ffmpeg sends real
 * H.264 + Opus RTP, as Ring does, into a real StreamingSession.
 */
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createSocket } from 'node:dgram'
import type { Socket } from 'node:dgram'
import { ReplaySubject, Subject } from 'rxjs'
import { RtpPacket } from 'werift'
import { StreamingSession } from 'ring-client-api/streaming/streaming-session'

export const hasFfmpeg =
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
export class FakeRingCall {
  readonly onAudioRtp = new Subject<RtpPacket>()
  readonly onVideoRtp = new Subject<RtpPacket>()
  readonly onCallAnswered = new ReplaySubject<string>(1)
  readonly onCallEnded = new ReplaySubject<void>(1)
  readonly onError = new ReplaySubject<void>(1)
  private sockets: Socket[] = []
  private source?: ChildProcess
  private readonly videoSource
  private readonly keyFrameInterval
  /** How many key frames were requested, as Ring would get a PLI */
  keyFrameRequests = 0

  /**
   * `videoSource` is an ffmpeg lavfi graph producing the camera's picture.
   * `keyFrameInterval` is in frames, at 15 frames per second.
   */
  constructor(
    videoSource = 'testsrc=size=640x360:rate=15',
    keyFrameInterval = 15,
  ) {
    this.videoSource = videoSource
    this.keyFrameInterval = keyFrameInterval
  }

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
      this.videoSource,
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
      String(this.keyFrameInterval),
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
    // the source sends key frames on its own schedule
    this.keyFrameRequests++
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

export function fakeCamera(videoSource?: string, keyFrameInterval?: number) {
  const calls: FakeRingCall[] = [],
    camera: any = {
      name: 'Test Cam',
      calls,
      async startLiveCall() {
        const call = new FakeRingCall(videoSource, keyFrameInterval)
        calls.push(call)
        await call.start()
        return new StreamingSession(camera, call as any)
      },
    }
  return camera
}
