import { describe, it, expect } from 'vitest';
import { readVarint, parseProperties, parseFlags, parseBlipFrame, blipDecoder } from '../blip';
import type { RawFrame } from '@darkrideapp/plugin-sdk/react';
import pako from 'pako';

// Helper: encode a Uint8Array to base64
function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

// Helper: encode a varint
function encodeVarint(value: number): number[] {
  const bytes: number[] = [];
  while (value > 0x7f) {
    bytes.push((value & 0x7f) | 0x80);
    value >>>= 7;
  }
  bytes.push(value & 0x7f);
  return bytes;
}

// Helper: build a BLIP frame with CRC32 placeholder
function buildBlipFrame(
  messageNumber: number,
  flags: number,
  properties: Record<string, string>,
  body: string = '',
): Uint8Array {
  const encoder = new TextEncoder();

  // Encode properties as NUL-delimited pairs
  const propParts: number[] = [];
  for (const [key, val] of Object.entries(properties)) {
    const keyBytes = encoder.encode(key);
    const valBytes = encoder.encode(val);
    propParts.push(...keyBytes, 0, ...valBytes, 0);
  }
  const propsLenVarint = encodeVarint(propParts.length);

  const bodyBytes = encoder.encode(body);
  const msgNumVarint = encodeVarint(messageNumber);
  const flagsVarint = encodeVarint(flags);

  // CRC32 placeholder (4 zero bytes)
  const crc = [0, 0, 0, 0];

  const totalLen = msgNumVarint.length + flagsVarint.length +
    propsLenVarint.length + propParts.length + bodyBytes.length + crc.length;

  const result = new Uint8Array(totalLen);
  let offset = 0;

  for (const b of msgNumVarint) result[offset++] = b;
  for (const b of flagsVarint) result[offset++] = b;
  for (const b of propsLenVarint) result[offset++] = b;
  for (const b of propParts) result[offset++] = b;
  for (const b of bodyBytes) result[offset++] = b;
  for (const b of crc) result[offset++] = b;

  return result;
}

function makeRawFrame(overrides: Partial<RawFrame> & { payload: string }): RawFrame {
  return {
    id: 1,
    direction: 'send',
    opcode: 'binary',
    isBinary: true,
    payloadSize: 100,
    timestamp: '2024-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('readVarint', () => {
  it('reads single-byte varint', () => {
    const data = new Uint8Array([42]);
    expect(readVarint(data, 0)).toEqual([42, 1]);
  });

  it('reads multi-byte varint', () => {
    // 300 = 0b100101100 → 0xAC 0x02
    const data = new Uint8Array([0xac, 0x02]);
    expect(readVarint(data, 0)).toEqual([300, 2]);
  });

  it('reads varint at offset', () => {
    const data = new Uint8Array([0xff, 42]);
    expect(readVarint(data, 1)).toEqual([42, 1]);
  });

  it('reads zero', () => {
    const data = new Uint8Array([0]);
    expect(readVarint(data, 0)).toEqual([0, 1]);
  });

  it('throws on empty input', () => {
    expect(() => readVarint(new Uint8Array([]), 0)).toThrow('Empty varint');
  });
});

describe('parseProperties', () => {
  it('parses NUL-delimited key-value pairs', () => {
    const encoder = new TextEncoder();
    // Properties: "Profile" NUL "rev" NUL
    const NUL = '\x00';
    const propsContent = encoder.encode('Profile' + NUL + 'rev' + NUL);
    const lenVarint = encodeVarint(propsContent.length);
    const data = new Uint8Array([...lenVarint, ...propsContent]);

    const [props, end] = parseProperties(data);
    expect(props).toEqual({ Profile: 'rev' });
    expect(end).toBe(lenVarint.length + propsContent.length);
  });

  it('parses multiple properties', () => {
    const encoder = new TextEncoder();
    const NUL = '\x00';
    const propsContent = encoder.encode('Profile' + NUL + 'changes' + NUL + 'Error-Code' + NUL + '404' + NUL);
    const lenVarint = encodeVarint(propsContent.length);
    const data = new Uint8Array([...lenVarint, ...propsContent]);

    const [props] = parseProperties(data);
    expect(props).toEqual({ Profile: 'changes', 'Error-Code': '404' });
  });

  it('returns empty for zero-length properties', () => {
    const data = new Uint8Array([0]); // varint 0
    const [props, end] = parseProperties(data);
    expect(props).toEqual({});
    expect(end).toBe(1);
  });

  it('returns empty for empty input', () => {
    const [props, end] = parseProperties(new Uint8Array([]));
    expect(props).toEqual({});
    expect(end).toBe(0);
  });
});

describe('parseFlags', () => {
  it('returns empty for no flags', () => {
    expect(parseFlags(0x00)).toEqual([]);
  });

  it('detects compressed flag', () => {
    expect(parseFlags(0x08)).toContain('compressed');
  });

  it('detects urgent flag', () => {
    expect(parseFlags(0x10)).toContain('urgent');
  });

  it('detects noreply flag', () => {
    expect(parseFlags(0x20)).toContain('noreply');
  });

  it('detects multiple flags', () => {
    const flags = parseFlags(0x08 | 0x10 | 0x20);
    expect(flags).toContain('compressed');
    expect(flags).toContain('urgent');
    expect(flags).toContain('noreply');
  });
});

describe('parseBlipFrame', () => {
  it('parses a basic MSG frame', () => {
    const frameData = buildBlipFrame(1, 0x00, { Profile: 'rev' }, 'hello');
    const raw = makeRawFrame({ payload: toBase64(frameData) });

    const result = parseBlipFrame(raw);
    expect(result).not.toBeNull();
    expect(result!.messageNumber).toBe(1);
    expect(result!.type).toBe(0x00);
    expect(result!.compressed).toBe(false);
    expect(result!.moreComing).toBe(false);
  });

  it('parses flags correctly', () => {
    const flags = 0x01 | 0x08 | 0x10; // RPY + compressed + urgent
    const frameData = buildBlipFrame(5, flags, {});
    const raw = makeRawFrame({ payload: toBase64(frameData) });

    const result = parseBlipFrame(raw);
    expect(result).not.toBeNull();
    expect(result!.type).toBe(0x01); // RPY
    expect(result!.compressed).toBe(true);
    expect(result!.urgent).toBe(true);
  });

  it('detects moreComing flag', () => {
    const flags = 0x00 | 0x40; // MSG + moreComing
    const frameData = buildBlipFrame(1, flags, { Profile: 'rev' });
    const raw = makeRawFrame({ payload: toBase64(frameData) });

    const result = parseBlipFrame(raw);
    expect(result).not.toBeNull();
    expect(result!.moreComing).toBe(true);
  });

  it('returns null for non-binary frames', () => {
    const raw = makeRawFrame({ payload: 'hello', isBinary: false });
    expect(parseBlipFrame(raw)).toBeNull();
  });

  it('returns null for null payload', () => {
    const raw: RawFrame = { id: 1, direction: 'send', opcode: 'binary', payload: null, isBinary: true, payloadSize: 0, timestamp: '2024-01-01T00:00:00Z' };
    expect(parseBlipFrame(raw)).toBeNull();
  });

  it('returns null for too-short data', () => {
    const raw = makeRawFrame({ payload: toBase64(new Uint8Array([1])) }); // only 1 byte
    expect(parseBlipFrame(raw)).toBeNull();
  });
});

describe('blipDecoder.detect', () => {
  it('detects BLIP_3+CBMobile_3 protocol', () => {
    expect(blipDecoder.detect({ 'Sec-WebSocket-Protocol': 'BLIP_3+CBMobile_3' })).toBe(true);
  });

  it('detects case-insensitive key', () => {
    expect(blipDecoder.detect({ 'sec-websocket-protocol': 'BLIP_3+CBMobile_3' })).toBe(true);
  });

  it('detects case-insensitive value', () => {
    expect(blipDecoder.detect({ 'Sec-WebSocket-Protocol': 'blip_3' })).toBe(true);
  });

  it('does not match other protocols', () => {
    expect(blipDecoder.detect({ 'Sec-WebSocket-Protocol': 'graphql-ws' })).toBe(false);
  });

  it('does not match when header is missing', () => {
    expect(blipDecoder.detect({ 'Content-Type': 'text/html' })).toBe(false);
  });

  it('handles empty headers', () => {
    expect(blipDecoder.detect({})).toBe(false);
  });
});

describe('blipDecoder.decodeFrames', () => {
  it('decodes a single request message', () => {
    const frameData = buildBlipFrame(1, 0x00, { Profile: 'getCheckpoint' }, '{"client":"abc"}');
    const frames: RawFrame[] = [
      makeRawFrame({ id: 1, payload: toBase64(frameData), direction: 'send' }),
    ];

    const messages = blipDecoder.decodeFrames(frames);
    expect(messages).toHaveLength(1);
    expect(messages[0].messageNumber).toBe(1);
    expect(messages[0].typeLabel).toBe('REQ');
    expect(messages[0].type).toBe('request');
    expect(messages[0].direction).toBe('send');
    expect(messages[0].properties.Profile).toBe('getCheckpoint');
    expect(messages[0].body).toBe('{"client":"abc"}');
    expect(messages[0].rawFrameIds).toEqual([1]);
  });

  it('decodes a response message', () => {
    const frameData = buildBlipFrame(1, 0x01, {}, '{"rev":"2-abc"}');
    const frames: RawFrame[] = [
      makeRawFrame({ id: 2, payload: toBase64(frameData), direction: 'receive' }),
    ];

    const messages = blipDecoder.decodeFrames(frames);
    expect(messages).toHaveLength(1);
    expect(messages[0].typeLabel).toBe('RPY');
    expect(messages[0].type).toBe('response');
    expect(messages[0].direction).toBe('receive');
  });

  it('decodes error messages', () => {
    const frameData = buildBlipFrame(4, 0x02, { 'Error-Code': '404', 'Error-Domain': 'HTTP' }, 'missing');
    const frames: RawFrame[] = [
      makeRawFrame({ id: 3, payload: toBase64(frameData), direction: 'receive' }),
    ];

    const messages = blipDecoder.decodeFrames(frames);
    expect(messages).toHaveLength(1);
    expect(messages[0].typeLabel).toBe('ERR');
    expect(messages[0].properties['Error-Code']).toBe('404');
  });

  it('reassembles fragmented messages', () => {
    // First fragment: moreComing flag set
    const frag1Data = buildBlipFrame(1, 0x00 | 0x40, { Profile: 'rev' }, 'part1');
    // Second fragment: same message number, no moreComing
    // Subsequent fragments have no properties section - just raw body + CRC
    const encoder = new TextEncoder();
    const bodyBytes = encoder.encode('part2');
    const msgNumVarint = encodeVarint(1);
    const flagsVarint = encodeVarint(0x00); // MSG, no moreComing
    // For subsequent fragments: varint msgNum + varint flags + body + CRC
    const propsLenVarint = encodeVarint(0); // zero-length properties
    const crc = [0, 0, 0, 0];
    const frag2 = new Uint8Array([
      ...msgNumVarint, ...flagsVarint, ...propsLenVarint, ...bodyBytes, ...crc,
    ]);

    const frames: RawFrame[] = [
      makeRawFrame({ id: 1, payload: toBase64(frag1Data), direction: 'send', timestamp: '2024-01-01T00:00:00Z' }),
      makeRawFrame({ id: 2, payload: toBase64(frag2), direction: 'send', timestamp: '2024-01-01T00:00:01Z' }),
    ];

    const messages = blipDecoder.decodeFrames(frames);
    expect(messages).toHaveLength(1);
    expect(messages[0].body).toContain('part1');
    expect(messages[0].body).toContain('part2');
    expect(messages[0].rawFrameIds).toEqual([1, 2]);
    expect(messages[0].properties.Profile).toBe('rev');
  });

  it('marks undecompressible compressed frames', () => {
    // Frame with compressed flag but payload is NOT valid deflate data
    const frameData = buildBlipFrame(1, 0x00 | 0x08, { Profile: 'rev' }, 'not-real-compressed');
    const frames: RawFrame[] = [
      makeRawFrame({ id: 1, payload: toBase64(frameData) }),
    ];

    const messages = blipDecoder.decodeFrames(frames);
    expect(messages).toHaveLength(1);
    expect(messages[0].flags).toContain('compressed');
    expect(messages[0].body).toMatch(/\[compressed/);
  });

  it('decompresses compressed frames using shared context', () => {
    const encoder = new TextEncoder();
    const NUL = '\x00';

    // Use pako.Deflate in raw mode to simulate BLIP's shared deflate context
    const deflater = new pako.Deflate({ raw: true });

    // Frame 1: compressed REQ
    const props1 = encoder.encode('Profile' + NUL + 'changes' + NUL);
    const propsLen1 = encodeVarint(props1.length);
    const body1 = encoder.encode('{"seq":42}');
    const uncompressed1 = new Uint8Array([...propsLen1, ...props1, ...body1]);

    // Compress with sync flush (shared context, not finalized)
    (deflater as any).chunks.length = 0;
    deflater.push(uncompressed1, pako.constants.Z_SYNC_FLUSH);
    const compChunks1: Uint8Array[] = (deflater as any).chunks;
    const comp1Total = compChunks1.reduce((s: number, c: Uint8Array) => s + c.length, 0);
    const comp1 = new Uint8Array(comp1Total);
    let off = 0;
    for (const ch of compChunks1) { comp1.set(ch, off); off += ch.length; }
    // Strip trailing sync flush marker (BLIP frames don't include it in the wire data)
    const comp1Stripped = comp1.slice(0, comp1.length - 4);

    // Build wire frame 1
    const msgNum1 = encodeVarint(1);
    const flags1 = encodeVarint(0x00 | 0x08); // MSG + compressed
    const crc = [0, 0, 0, 0];
    const frame1Data = new Uint8Array([...msgNum1, ...flags1, ...comp1Stripped, ...crc]);

    // Frame 2: compressed RPY using same deflate context
    const props2 = encoder.encode('Profile' + NUL + 'rev' + NUL);
    const propsLen2 = encodeVarint(props2.length);
    const body2 = encoder.encode('{"rev":"2-abc"}');
    const uncompressed2 = new Uint8Array([...propsLen2, ...props2, ...body2]);

    (deflater as any).chunks.length = 0;
    deflater.push(uncompressed2, pako.constants.Z_SYNC_FLUSH);
    const compChunks2: Uint8Array[] = (deflater as any).chunks;
    const comp2Total = compChunks2.reduce((s: number, c: Uint8Array) => s + c.length, 0);
    const comp2 = new Uint8Array(comp2Total);
    off = 0;
    for (const ch of compChunks2) { comp2.set(ch, off); off += ch.length; }
    const comp2Stripped = comp2.slice(0, comp2.length - 4);

    const msgNum2 = encodeVarint(2);
    const flags2 = encodeVarint(0x01 | 0x08); // RPY + compressed
    const frame2Data = new Uint8Array([...msgNum2, ...flags2, ...comp2Stripped, ...crc]);

    const frames: RawFrame[] = [
      makeRawFrame({ id: 1, payload: toBase64(frame1Data), direction: 'send', timestamp: '2024-01-01T00:00:00Z' }),
      makeRawFrame({ id: 2, payload: toBase64(frame2Data), direction: 'send', timestamp: '2024-01-01T00:00:01Z' }),
    ];

    const messages = blipDecoder.decodeFrames(frames);
    expect(messages).toHaveLength(2);

    // First message (REQ) should decompress properly
    expect(messages[0].typeLabel).toBe('REQ');
    expect(messages[0].flags).toContain('compressed');
    expect(messages[0].properties.Profile).toBe('changes');
    expect(messages[0].body).toBe('{"seq":42}');

    // Second message (RPY) depends on shared context — should also decompress
    expect(messages[1].typeLabel).toBe('RPY');
    expect(messages[1].properties.Profile).toBe('rev');
    expect(messages[1].body).toBe('{"rev":"2-abc"}');
  });

  it('decodes every frame in a long compressed run, past pako\'s internal output buffer size', () => {
    // Regression test: pako's Inflate reuses/resets an internal ~64KB output
    // buffer across push() calls. A prior implementation read intermediate
    // results by slicing strm.output using cumulative strm.total_out offsets,
    // which silently returned an empty array (no error) once the shared
    // per-direction deflate stream produced more than one buffer's worth of
    // output — leaving every later message on a busy connection permanently
    // blank (properties: {}, no body). Real-world capture: 3415 of 3797
    // request messages came back blank on a single Couchbase Sync Gateway
    // BLIP session. This builds enough compressed frames on one shared
    // context to comfortably cross that boundary and asserts none go blank.
    const encoder = new TextEncoder();
    const NUL = '\x00';
    const deflater = new pako.Deflate({ raw: true });

    function compressFrame(messageNumber: number, profile: string, body: string): Uint8Array {
      const props = encoder.encode('Profile' + NUL + profile + NUL);
      const propsLen = encodeVarint(props.length);
      const bodyBytes = encoder.encode(body);
      const uncompressed = new Uint8Array([...propsLen, ...props, ...bodyBytes]);

      (deflater as any).chunks.length = 0;
      deflater.push(uncompressed, pako.constants.Z_SYNC_FLUSH);
      const compChunks: Uint8Array[] = (deflater as any).chunks;
      const total = compChunks.reduce((s: number, c: Uint8Array) => s + c.length, 0);
      const compressed = new Uint8Array(total);
      let off = 0;
      for (const c of compChunks) { compressed.set(c, off); off += c.length; }
      const stripped = compressed.slice(0, compressed.length - 4); // drop sync-flush marker

      const msgNum = encodeVarint(messageNumber);
      const flags = encodeVarint(0x00 | 0x08); // MSG + compressed
      const crc = [0, 0, 0, 0];
      return new Uint8Array([...msgNum, ...flags, ...stripped, ...crc]);
    }

    // Each body is a few KB of unique-ish content (low compressibility keeps
    // per-frame compressed output non-trivial) so the shared context's
    // cumulative decompressed output comfortably exceeds pako's ~64KB
    // internal buffer well before the last frame.
    const FRAME_COUNT = 60;
    const frames: RawFrame[] = [];
    const bodies: string[] = [];
    for (let i = 0; i < FRAME_COUNT; i++) {
      const body = JSON.stringify({ index: i, id: `wdw.facility.${i}`, blob: 'x'.repeat(1500) + i });
      bodies.push(body);
      const frameData = compressFrame(i + 1, 'rev', body);
      frames.push(makeRawFrame({
        id: i + 1,
        payload: toBase64(frameData),
        direction: 'receive',
        timestamp: `2024-01-01T00:00:${String(i).padStart(2, '0')}Z`,
      }));
    }

    const messages = blipDecoder.decodeFrames(frames);
    expect(messages).toHaveLength(FRAME_COUNT);

    const blank = messages.filter(m => Object.keys(m.properties).length === 0 && !m.body);
    expect(blank).toEqual([]);

    messages.forEach((m, i) => {
      expect(m.properties.Profile).toBe('rev');
      expect(m.body).toBe(bodies[i]);
    });
  });

  it('handles text frames in BLIP connection', () => {
    const frames: RawFrame[] = [
      makeRawFrame({ id: 1, payload: 'hello text', isBinary: false, opcode: 'text' }),
    ];

    const messages = blipDecoder.decodeFrames(frames);
    expect(messages).toHaveLength(1);
    expect(messages[0].typeLabel).toBe('TXT');
    expect(messages[0].error).toBe('Text frame in BLIP connection');
    expect(messages[0].body).toBe('hello text');
  });

  it('handles malformed binary frames gracefully', () => {
    const frames: RawFrame[] = [
      makeRawFrame({ id: 1, payload: toBase64(new Uint8Array([0xff])) }),
    ];

    const messages = blipDecoder.decodeFrames(frames);
    expect(messages).toHaveLength(1);
    expect(messages[0].error).toBe('Failed to parse BLIP frame');
  });

  it('handles empty frame list', () => {
    expect(blipDecoder.decodeFrames([])).toEqual([]);
  });

  it('does not merge a REQ and an unrelated RPY that share direction + message number', () => {
    // BLIP message numbers are assigned per-originator: each peer has its own
    // sequential counter for messages IT sends as a request, and a reply is
    // sent by the OTHER peer but tagged with the request's number. So peer A's
    // own request #1 and peer A's reply to peer B's request #1 both travel in
    // the same direction (A -> B) carrying the same message number, yet are
    // completely unrelated messages. Reassembly must not merge them.
    //
    // Reproduces a real Couchbase Sync Gateway capture: client sends
    // getCheckpoint as its own request #1 (up, MSG); server later sends its
    // own "changes" push as server's request #1 (down, MSG); the client's
    // reply to that (up, RPY) reuses message number 1 in the "up" direction.
    const ownReq = buildBlipFrame(1, 0x00, { Profile: 'getCheckpoint' }, '{"client":"abc"}');
    const replyToPeer = buildBlipFrame(1, 0x01, { Profile: 'changes' }, '[]');

    const frames: RawFrame[] = [
      makeRawFrame({ id: 1, payload: toBase64(ownReq), direction: 'send', timestamp: '2024-01-01T00:00:00Z' }),
      makeRawFrame({ id: 2, payload: toBase64(replyToPeer), direction: 'send', timestamp: '2024-01-01T00:00:01Z' }),
    ];

    const messages = blipDecoder.decodeFrames(frames);
    expect(messages).toHaveLength(2);

    const req = messages.find(m => m.typeLabel === 'REQ');
    const rpy = messages.find(m => m.typeLabel === 'RPY');
    expect(req).toBeDefined();
    expect(rpy).toBeDefined();
    expect(req!.properties.Profile).toBe('getCheckpoint');
    expect(req!.body).toBe('{"client":"abc"}');
    expect(req!.rawFrameIds).toEqual([1]);
    expect(rpy!.properties.Profile).toBe('changes');
    expect(rpy!.body).toBe('[]');
    expect(rpy!.rawFrameIds).toEqual([2]);
  });

  it('separates messages by direction', () => {
    // Same message number but different directions = different messages
    const req = buildBlipFrame(1, 0x00, { Profile: 'rev' }, 'request');
    const rpy = buildBlipFrame(1, 0x01, {}, 'response');

    const frames: RawFrame[] = [
      makeRawFrame({ id: 1, payload: toBase64(req), direction: 'send', timestamp: '2024-01-01T00:00:00Z' }),
      makeRawFrame({ id: 2, payload: toBase64(rpy), direction: 'receive', timestamp: '2024-01-01T00:00:01Z' }),
    ];

    const messages = blipDecoder.decodeFrames(frames);
    expect(messages).toHaveLength(2);
    expect(messages[0].direction).toBe('send');
    expect(messages[0].typeLabel).toBe('REQ');
    expect(messages[1].direction).toBe('receive');
    expect(messages[1].typeLabel).toBe('RPY');
  });
});
