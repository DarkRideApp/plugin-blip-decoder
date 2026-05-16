import { describe, it, expect } from 'vitest';
import definition from '../darkride-plugin';
import { blipDecoder } from '../frontend/blip';

describe('BLIP Decoder Plugin', () => {
  it('exports a valid plugin definition', () => {
    expect(definition.name).toBe('blip-decoder');
    // `register` is required by the SDK; verify it's present and callable.
    expect(typeof definition.register).toBe('function');
  });

  it('exports a decoder with the SDK ProtocolDecoder shape', () => {
    expect(blipDecoder.id).toBe('blip');
    expect(typeof blipDecoder.name).toBe('string');
    expect(typeof blipDecoder.detect).toBe('function');
    expect(typeof blipDecoder.decodeFrames).toBe('function');
  });

  it('detects BLIP via the Sec-WebSocket-Protocol header', () => {
    expect(blipDecoder.detect({ 'sec-websocket-protocol': 'BLIP_3+CBMobile_4' })).toBe(true);
    expect(blipDecoder.detect({ 'Sec-WebSocket-Protocol': 'blip_3+cbmobile_4' })).toBe(true);
    expect(blipDecoder.detect({ 'sec-websocket-protocol': 'mqtt' })).toBe(false);
    expect(blipDecoder.detect({})).toBe(false);
  });

  it('returns an empty result for an empty frame array', () => {
    expect(blipDecoder.decodeFrames([])).toEqual([]);
  });

  it('produces decode-error entries for non-binary frames (rather than throwing)', () => {
    const textFrame = {
      id: 1,
      direction: 'receive' as const,
      opcode: 'text',
      payload: 'hello',
      isBinary: false,
      payloadSize: 5,
      timestamp: '2026-01-01T00:00:00.000Z',
    };
    const messages = blipDecoder.decodeFrames([textFrame]);
    // BLIP decoder surfaces non-binary frames as unknown-type entries instead
    // of throwing — the inspector still gets to display something useful.
    expect(messages.length).toBeGreaterThanOrEqual(1);
    expect(messages[0].rawFrameIds).toContain(1);
  });
});
