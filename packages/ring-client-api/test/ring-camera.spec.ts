import {
  getBatteryLevel,
  cleanSnapshotUuid,
  getUsableSnapshotUuid,
  RingCamera,
} from '../ring-camera.ts'
import { StreamingSession } from '../streaming/streaming-session.ts'
import { describe, expect, it, vi } from 'vitest'

describe('Ring Camera', () => {
  describe('battery level', () => {
    it('should handle string battery life', () => {
      expect(
        getBatteryLevel({
          battery_life: '49',
        }),
      ).toEqual(49)
    })

    it('should handle null battery life', () => {
      expect(getBatteryLevel({ battery_life: null })).toEqual(null)
    })

    it('should handle right battery only', () => {
      expect(
        getBatteryLevel({ battery_life: null, battery_life_2: 24 }),
      ).toEqual(24)
    })

    it('should handle left battery only', () => {
      expect(
        getBatteryLevel({ battery_life: 76, battery_life_2: null }),
      ).toEqual(76)
    })

    it('should handle dual batteries', () => {
      expect(
        getBatteryLevel({ battery_life: '92', battery_life_2: 84 }),
      ).toEqual(84)
      expect(
        getBatteryLevel({ battery_life: '92', battery_life_2: 100 }),
      ).toEqual(92)
    })
  })

  describe('cleanSnapshotUuid', () => {
    it('should return the original uuid if it is already clean', () => {
      expect(cleanSnapshotUuid('c2a0a397-3538-422d-bb4e-51837a56b870')).toBe(
        'c2a0a397-3538-422d-bb4e-51837a56b870',
      )
    })

    it('should return remove anything after :', () => {
      expect(
        cleanSnapshotUuid('c2a0a397-3538-422d-bb4e-51837a56b870:122429140'),
      ).toBe('c2a0a397-3538-422d-bb4e-51837a56b870')
    })

    it('should handle falsy values', () => {
      expect(cleanSnapshotUuid(undefined)).toBe(undefined)
      expect(cleanSnapshotUuid(null)).toBe(null)
    })
  })

  describe('getUsableSnapshotUuid', () => {
    it('should return real uuids unchanged', () => {
      expect(
        getUsableSnapshotUuid('c2a0a397-3538-422d-bb4e-51837a56b870:122429140'),
      ).toBe('c2a0a397-3538-422d-bb4e-51837a56b870:122429140')
      expect(
        getUsableSnapshotUuid('c2a0a397-3538-422d-bb4e-51837a56b870'),
      ).toBe('c2a0a397-3538-422d-bb4e-51837a56b870')
    })

    it('should treat all-zero placeholder uuids as missing', () => {
      expect(
        getUsableSnapshotUuid('00000000000000000000000000000000'),
      ).toBeUndefined()
      expect(
        getUsableSnapshotUuid('00000000000000000000000000000000:122429140'),
      ).toBeUndefined()
      expect(
        getUsableSnapshotUuid('00000000-0000-0000-0000-000000000000'),
      ).toBeUndefined()
    })

    it('should treat falsy values as missing', () => {
      expect(getUsableSnapshotUuid(undefined)).toBeUndefined()
      expect(getUsableSnapshotUuid(null)).toBeUndefined()
      expect(getUsableSnapshotUuid('')).toBeUndefined()
    })
  })

  describe('model', () => {
    function modelForKind(kind: string) {
      const mockCameraData = {
          id: 123456,
          description: 'Test Camera',
          kind,
          settings: {},
        } as any,
        mockRestClient = {
          request: vi.fn(),
          onSession: {
            pipe: vi.fn().mockReturnValue({
              subscribe: vi.fn(),
            }),
          },
        } as any

      return new RingCamera(mockCameraData, false, mockRestClient, false).model
    }

    it('should name the Indoor Cam generations', () => {
      expect(modelForKind('stickup_cam_mini')).toEqual('Indoor Cam')
      expect(modelForKind('stickup_cam_mini_v2')).toEqual(
        'Indoor Cam (2nd Gen)',
      )
    })

    it('should name the Pan-Tilt Indoor Cam', () => {
      expect(modelForKind('stickup_cam_mini_ptz_v1')).toEqual(
        'Pan-Tilt Indoor Cam',
      )
    })

    it('should name the Battery Doorbell 2K Plus', () => {
      expect(modelForKind('cocoa_doorbell_v4')).toEqual(
        'Battery Doorbell 2K Plus',
      )
    })

    it('should fall back to Unknown Model for an unrecognized kind', () => {
      expect(modelForKind('not_a_real_camera_kind')).toEqual('Unknown Model')
    })
  })

  describe('startLiveCall', () => {
    it('should throw an error when live_view_disabled is true', async () => {
      // Create a mock camera data object with minimal required fields
      const mockCameraData = {
          id: 123456,
          description: 'Test Camera',
          kind: 'lpd_v1',
          settings: {
            live_view_disabled: true,
            sheila_settings: {
              cv_processing_enabled: true,
              local_storage_enabled: false,
            },
            server_settings: {
              ring_media_server_enabled: true,
            },
          },
        } as any,
        // Create a mock rest client
        mockRestClient = {
          request: vi.fn(),
          onSession: {
            pipe: vi.fn().mockReturnValue({
              subscribe: vi.fn(),
            }),
          },
        } as any,
        // Create a RingCamera instance
        camera = new RingCamera(mockCameraData, false, mockRestClient, false)

      // Attempt to start a live call and expect it to throw
      await expect(camera.startLiveCall()).rejects.toThrow(
        /Live view is currently disabled for Test Camera.*Enable live view for this camera in the Ring app to start streaming/,
      )
    })

    it('should not throw an error when live_view_disabled is false', async () => {
      // Create a mock camera data object
      const mockCameraData = {
          id: 123456,
          description: 'Test Camera',
          kind: 'lpd_v1',
          settings: {
            live_view_disabled: false,
            sheila_settings: {
              cv_processing_enabled: true,
              local_storage_enabled: false,
            },
            server_settings: {
              ring_media_server_enabled: true,
            },
          },
        } as any,
        // Create a mock rest client
        mockRestClient = {
          request: vi.fn().mockResolvedValue({ ticket: 'mock-ticket' }),
          onSession: {
            pipe: vi.fn().mockReturnValue({
              subscribe: vi.fn(),
            }),
          },
        } as any,
        // Create a RingCamera instance
        camera = new RingCamera(mockCameraData, false, mockRestClient, false),
        // startLiveCall should succeed and return a StreamingSession
        session = await camera.startLiveCall()
      expect(session).toBeDefined()
      expect(session).toBeInstanceOf(StreamingSession)
    })
  })
})
