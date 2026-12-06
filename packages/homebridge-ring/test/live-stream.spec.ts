import { describe, expect, it, vi } from 'vitest'
import { ReplaySubject, Subject } from 'rxjs'
import { PersistentLiveStream, StreamLease } from '../live-stream.ts'

function fakeSession() {
  const onCallEnded = new ReplaySubject<void>(1),
    handle = { stop: vi.fn(), onExit: new Subject<void>() }
  return {
    onCallEnded,
    onVideoRtp: new Subject(),
    onAudioRtp: new Subject(),
    handle,
    startTranscoding: vi.fn(() => Promise.resolve(handle)),
    stop: vi.fn(() => onCallEnded.next()),
    requestKeyFrame: vi.fn(),
    activateCameraSpeaker: vi.fn(),
    sendAudioPacket: vi.fn(),
  }
}

describe('StreamLease', () => {
  it('a shared lease stops its own ffmpeg but leaves the call open', async () => {
    const session = fakeSession(),
      lease = new StreamLease(session as any, false)

    await lease.startTranscoding({ output: [] })
    expect(session.startTranscoding).toHaveBeenCalledWith(
      expect.objectContaining({ endCallOnExit: false }),
    )

    lease.stop()
    expect(session.handle.stop).toHaveBeenCalled()
    expect(session.stop).not.toHaveBeenCalled()
  })

  it('an owned lease ends the call when stopped', () => {
    const session = fakeSession(),
      lease = new StreamLease(session as any, true),
      ended = vi.fn()
    lease.onCallEnded.subscribe(ended)

    lease.stop()
    expect(session.stop).toHaveBeenCalled()
    expect(ended).toHaveBeenCalledTimes(1)
  })

  it('ends when the underlying call ends', () => {
    const session = fakeSession(),
      lease = new StreamLease(session as any, false)
    session.onCallEnded.next()
    expect(lease.hasEnded).toBe(true)
  })
})

describe('PersistentLiveStream', () => {
  it('reconnects after Ring ends the call, until released', async () => {
    vi.useFakeTimers()
    try {
      const sessions: ReturnType<typeof fakeSession>[] = [],
        camera: any = {
          name: 'Cam',
          startLiveCall: vi.fn(() => {
            const session = fakeSession()
            sessions.push(session)
            return Promise.resolve(session)
          }),
        },
        stream = new PersistentLiveStream(camera)

      stream.acquire('a')
      await vi.waitFor(() => expect(stream.session).toBe(sessions[0]))

      // Ring drops the call
      sessions[0].onCallEnded.next()
      expect(stream.session).toBeUndefined()
      await vi.advanceTimersByTimeAsync(2000)
      expect(stream.session).toBe(sessions[1])

      const lease = await stream.lease(1000)
      expect(lease?.ownsSession).toBe(false)

      stream.release('a')
      expect(sessions[1].stop).toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(120000)
      expect(camera.startLiveCall).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the call while any consumer still wants it', async () => {
    const session = fakeSession(),
      camera: any = {
        name: 'Cam',
        startLiveCall: vi.fn(() => Promise.resolve(session)),
      },
      stream = new PersistentLiveStream(camera)

    stream.acquire('live-view')
    stream.acquire('hksv')
    await vi.waitFor(() => expect(stream.session).toBe(session))

    stream.release('hksv')
    expect(session.stop).not.toHaveBeenCalled()
    stream.release('live-view')
    expect(session.stop).toHaveBeenCalled()
  })

  it('does not lease when nobody wants the stream', async () => {
    const stream = new PersistentLiveStream({ name: 'Cam' } as any)
    expect(await stream.lease(10)).toBeUndefined()
  })
})
