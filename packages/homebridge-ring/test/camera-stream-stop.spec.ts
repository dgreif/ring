import { describe, expect, it, vi } from 'vitest'
import { CameraSource } from '../camera-source.ts'

describe('CameraSource stopped before Ring answers', () => {
  it('ends the late Ring call instead of leaving it running', async () => {
    const answer = Promise.withResolvers<{ stop: () => void }>(),
      liveCall = { stop: vi.fn() },
      source = Object.assign(Object.create(CameraSource.prototype), {
        ringCamera: { name: 'Front Door', startLiveCall: () => answer.promise },
        sessions: {},
        preparing: {},
      }) as CameraSource,
      prepared = vi.fn(),
      stopped = vi.fn()

    const preparing = source.prepareStream({ sessionID: 's1' } as any, prepared)
    await source.handleStreamRequest(
      { sessionID: 's1', type: 'stop' } as any,
      stopped,
    )
    answer.resolve(liveCall)
    await preparing

    expect(stopped).toHaveBeenCalledWith()
    expect(liveCall.stop).toHaveBeenCalled()
    expect(prepared).toHaveBeenCalledWith(expect.any(Error))
  })
})
