import { afterEach, describe, expect, it, vi } from 'vitest'
import { Intercom } from '../intercom.ts'
import {
  getCharacteristic,
  hap,
  initAccessory,
  mockRingIntercom,
} from './harness.ts'

const { SECURED, UNSECURED } = hap.Characteristic.LockTargetState,
  confirmedUnlock = { result: { code: 0 } },
  ringError = { error: { code: -32001, message: 'Server error' } },
  { SERVICE_COMMUNICATION_FAILURE } = hap.HAPStatus

function deferRingResponse() {
  let resolve!: (response: unknown) => void
  const promise = new Promise<unknown>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

function createIntercom() {
  const device = mockRingIntercom(),
    { platformAccessory } = initAccessory(
      Intercom,
      device,
      'Lobby Intercom',
      'intercom-1',
    ),
    current = getCharacteristic(
      platformAccessory,
      hap.Service.LockMechanism,
      hap.Characteristic.LockCurrentState,
    ),
    target = getCharacteristic(
      platformAccessory,
      hap.Service.LockMechanism,
      hap.Characteristic.LockTargetState,
    )

  return { device, current, target }
}

describe('Intercom', () => {
  afterEach(() => vi.useRealTimers())

  it('shares one Ring request, then accepts another unlock after the logical reset', async () => {
    vi.useFakeTimers()
    const { device, current, target } = createIntercom(),
      response = deferRingResponse()
    device.unlock.mockReturnValueOnce(response.promise)

    const first = target.handleSetRequest(UNSECURED),
      second = target.handleSetRequest(UNSECURED)
    expect(device.unlock).toHaveBeenCalledTimes(1)
    expect([current.value, target.value]).toEqual([SECURED, SECURED])

    response.resolve(confirmedUnlock)
    await Promise.all([first, second])
    expect([current.value, target.value]).toEqual([UNSECURED, UNSECURED])

    await vi.advanceTimersByTimeAsync(4999)
    expect([current.value, target.value]).toEqual([UNSECURED, UNSECURED])
    await vi.advanceTimersByTimeAsync(1)
    expect([current.value, target.value]).toEqual([SECURED, SECURED])
    expect(device.unlock).toHaveBeenCalledTimes(1)

    await target.handleSetRequest(UNSECURED)
    expect(device.unlock).toHaveBeenCalledTimes(2)
    expect([current.value, target.value]).toEqual([UNSECURED, UNSECURED])
  })

  it('reports a shared JSON-RPC failure without marking the lock unsecured', async () => {
    vi.useFakeTimers()
    const { device, current, target } = createIntercom(),
      response = deferRingResponse()
    device.unlock.mockReturnValueOnce(response.promise)

    const requests = Promise.allSettled([
      target.handleSetRequest(UNSECURED),
      target.handleSetRequest(UNSECURED),
    ])
    response.resolve(ringError)

    expect(await requests).toEqual([
      { status: 'rejected', reason: SERVICE_COMMUNICATION_FAILURE },
      { status: 'rejected', reason: SERVICE_COMMUNICATION_FAILURE },
    ])
    expect(device.unlock).toHaveBeenCalledTimes(1)
    expect([current.value, target.value]).toEqual([SECURED, SECURED])
    await expect(current.handleGetRequest()).resolves.toBe(SECURED)
    await expect(target.handleGetRequest()).resolves.toBe(SECURED)
    await vi.advanceTimersByTimeAsync(5000)
    expect([current.value, target.value]).toEqual([SECURED, SECURED])

    await target.handleSetRequest(UNSECURED)
    expect(device.unlock).toHaveBeenCalledTimes(2)
    expect([current.value, target.value]).toEqual([UNSECURED, UNSECURED])
  })

  it('reports a failed Ring request and keeps both states secured', async () => {
    const { device, current, target } = createIntercom()
    device.unlock.mockRejectedValueOnce(new Error('Network failed'))

    await expect(target.handleSetRequest(UNSECURED)).rejects.toBe(
      SERVICE_COMMUNICATION_FAILURE,
    )
    expect([current.value, target.value]).toEqual([SECURED, SECURED])
  })

  it.each([{ result: { code: -1 } }, {}])(
    'reports an unsuccessful Ring result (%j)',
    async (response) => {
      const { device, current, target } = createIntercom()
      device.unlock.mockResolvedValueOnce(response)

      await expect(target.handleSetRequest(UNSECURED)).rejects.toBe(
        SERVICE_COMMUNICATION_FAILURE,
      )
      expect([current.value, target.value]).toEqual([SECURED, SECURED])
    },
  )

  it('starts a new unlock after a logical lock while an earlier unlock is settling', async () => {
    vi.useFakeTimers()
    const { device, current, target } = createIntercom(),
      previousResponse = deferRingResponse(),
      nextResponse = deferRingResponse()
    device.unlock
      .mockReturnValueOnce(previousResponse.promise)
      .mockReturnValueOnce(nextResponse.promise)

    const previousUnlock = expect(
      target.handleSetRequest(UNSECURED),
    ).rejects.toBe(SERVICE_COMMUNICATION_FAILURE)
    await target.handleSetRequest(SECURED)
    expect(device.unlock.mock.calls[0][0]?.aborted).toBe(true)
    const nextUnlock = target.handleSetRequest(UNSECURED)

    previousResponse.resolve(confirmedUnlock)
    await previousUnlock
    expect([current.value, target.value]).toEqual([SECURED, SECURED])

    const concurrentUnlock = target.handleSetRequest(UNSECURED)
    expect(device.unlock).toHaveBeenCalledTimes(2)
    expect(device.unlock.mock.calls[1][0]?.aborted).toBe(false)
    nextResponse.resolve(confirmedUnlock)
    await Promise.all([nextUnlock, concurrentUnlock])
    expect([current.value, target.value]).toEqual([UNSECURED, UNSECURED])
  })

  it('aborts a pending Ring request at the deadline and accepts a fresh write', async () => {
    vi.useFakeTimers()
    const { device, current, target } = createIntercom()
    device.unlock.mockImplementationOnce(
      (signal) =>
        new Promise((_, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          })
        }),
    )

    const unlock = expect(target.handleSetRequest(UNSECURED)).rejects.toBe(
      SERVICE_COMMUNICATION_FAILURE,
    )
    await vi.advanceTimersByTimeAsync(7499)
    expect(device.unlock.mock.calls[0][0]?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await unlock
    expect(device.unlock.mock.calls[0][0]?.aborted).toBe(true)
    expect([current.value, target.value]).toEqual([SECURED, SECURED])

    await target.handleSetRequest(UNSECURED)
    expect(device.unlock).toHaveBeenCalledTimes(2)
    expect([current.value, target.value]).toEqual([UNSECURED, UNSECURED])
  })

  it('still reflects an unlock notification from the Ring app', async () => {
    vi.useFakeTimers()
    const { device, current, target } = createIntercom()

    device.onUnlocked.next(null)
    expect([current.value, target.value]).toEqual([UNSECURED, UNSECURED])
    await vi.advanceTimersByTimeAsync(5000)
    expect([current.value, target.value]).toEqual([SECURED, SECURED])
    expect(device.unlock).not.toHaveBeenCalled()
  })
})
