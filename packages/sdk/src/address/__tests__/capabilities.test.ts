/**
 * Which kinds a page announces (spec 8.2): a camera kind only where the
 * camera can open, so a page that cannot is sent the server's fallback.
 */

import { describe, expect, it, vi } from 'vitest';
import { afterEach } from 'vitest';
import { CHECK_IN_CAPABILITY, DOOR_PHOTO_CAPABILITY, cameraUsable, featureAllowedByPolicy, addressCapabilities } from '../capabilities';
import { createFlowsClient } from '../../flows/client';
import { registerAddress, unregisterAddress } from '../index';

afterEach(() => unregisterAddress());

const OK = { hasGetUserMedia: true, secureContext: true, policyAllowsCamera: true };

describe('addressCapabilities', () => {
  it('announces the check-in and the door photo where the camera can open', () => {
    expect(addressCapabilities(OK)).toEqual(['location_v1', 'address_capture_v1', 'agent_visit_v1', 'check_in_v1', 'door_photo_v1']);
    expect(CHECK_IN_CAPABILITY).toBe('check_in_v1');
    expect(DOOR_PHOTO_CAPABILITY).toBe('door_photo_v1');
  });
  it('keeps them back on a page that is not secure', () => {
    expect(addressCapabilities({ ...OK, secureContext: false })).not.toContain('check_in_v1');
  });
  it('keeps them back without getUserMedia', () => {
    expect(addressCapabilities({ ...OK, hasGetUserMedia: false })).toEqual(['location_v1', 'address_capture_v1', 'agent_visit_v1']);
  });
  it('keeps them back in a frame whose policy forbids the camera (no allow="camera")', () => {
    expect(cameraUsable({ ...OK, policyAllowsCamera: false })).toBe(false);
  });
  it('lets the prompt decide when the policy cannot be read', () => {
    expect(cameraUsable({ hasGetUserMedia: true })).toBe(true);
  });
  it('reads the permissions policy, or the older feature policy', () => {
    expect(featureAllowedByPolicy({ permissionsPolicy: { allowsFeature: (f: string) => f !== 'camera' } }, 'camera')).toBe(false);
    expect(featureAllowedByPolicy({ featurePolicy: { allowsFeature: () => true } }, 'camera')).toBe(true);
    expect(featureAllowedByPolicy({}, 'camera')).toBeUndefined();
    expect(featureAllowedByPolicy({ permissionsPolicy: { allowsFeature: () => { throw new Error('x'); } } }, 'camera')).toBeUndefined();
  });
});

describe('the client declares what the page can do', () => {
  it('sends the camera kinds in ?caps= and client.capabilities when the camera is usable', async () => {
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: () => Promise.resolve() } });
    registerAddress();
    try {
      const fetcher = vi.fn(async () => new Response('{}', { status: 200 }));
      const c = createFlowsClient({ flowRunId: 'fr_1', sdkToken: 't', fetcher: fetcher as unknown as typeof fetch });
      await c.get();
      await c.advance({});
      const [getUrl] = fetcher.mock.calls[0] as unknown as [string];
      expect(getUrl).toContain('caps=device_signals_v1,location_v1,address_capture_v1,agent_visit_v1,check_in_v1,door_photo_v1');
      const [, init] = fetcher.mock.calls[1] as unknown as [string, RequestInit];
      expect(JSON.parse(init.body as string).client.capabilities).toContain('door_photo_v1');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
