import type { ProtocolDecoder, RawFrame, DecodedMessage } from '@darkrideapp/plugin-sdk/react';
import pako from 'pako';

// BLIP message types (bits 0-2 of flags)
const MSG  = 0x00;  // Request
const RPY  = 0x01;  // Response
const ERR  = 0x02;  // Error response
const ACKMSG = 0x04; // Ack for request
const ACKRPY = 0x05; // Ack for response

// Flag bits
const FLAG_COMPRESSED  = 0x08;
const FLAG_URGENT      = 0x10;
const FLAG_NOREPLY     = 0x20;
const FLAG_MORECOMING  = 0x40;
const FLAG_TYPE_MASK   = 0x07;

// Sync flush marker appended after each compressed BLIP frame's payload
// so the shared inflate context flushes output for that frame.
const SYNC_FLUSH_MARKER = new Uint8Array([0x00, 0x00, 0xff, 0xff]);

interface BlipFrame {
  messageNumber: number;
  type: number;
  compressed: boolean;
  decompressedOk: boolean;  // true if compressed data was successfully inflated
  urgent: boolean;
  noreply: boolean;
  moreComing: boolean;
  propertiesAndBody: Uint8Array;  // everything after flags, before CRC32
  rawFrame: RawFrame;
}

/** Read an unsigned varint from a Uint8Array, returns [value, bytesRead] */
export function readVarint(data: Uint8Array, offset: number): [number, number] {
  let value = 0;
  let shift = 0;
  let bytesRead = 0;
  while (offset < data.length) {
    const byte = data[offset++];
    bytesRead++;
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
    if (shift > 28) throw new Error('Varint too large');
  }
  if (bytesRead === 0) throw new Error('Empty varint');
  return [value, bytesRead];
}

/** Parse NUL-delimited key-value properties from a BLIP frame */
export function parseProperties(data: Uint8Array): [Record<string, string>, number] {
  // Properties section starts with a varint length
  if (data.length === 0) return [{}, 0];

  const [propsLength, lenBytes] = readVarint(data, 0);
  if (propsLength === 0) return [{}, lenBytes];

  const propsEnd = lenBytes + propsLength;
  const propsData = data.slice(lenBytes, Math.min(propsEnd, data.length));

  const props: Record<string, string> = {};
  const decoder = new TextDecoder();
  let i = 0;
  while (i < propsData.length) {
    // Find key (NUL-terminated)
    const keyStart = i;
    while (i < propsData.length && propsData[i] !== 0) i++;
    const key = decoder.decode(propsData.slice(keyStart, i));
    i++; // skip NUL

    // Find value (NUL-terminated)
    const valStart = i;
    while (i < propsData.length && propsData[i] !== 0) i++;
    const val = decoder.decode(propsData.slice(valStart, i));
    i++; // skip NUL

    if (key) props[key] = val;
  }

  return [props, propsEnd];
}

/** Parse flags into human-readable labels */
export function parseFlags(flags: number): string[] {
  const result: string[] = [];
  if (flags & FLAG_COMPRESSED) result.push('compressed');
  if (flags & FLAG_URGENT) result.push('urgent');
  if (flags & FLAG_NOREPLY) result.push('noreply');
  return result;
}

function getTypeLabel(type: number): string {
  switch (type) {
    case MSG: return 'REQ';
    case RPY: return 'RPY';
    case ERR: return 'ERR';
    case ACKMSG: case ACKRPY: return 'ACK';
    default: return '???';
  }
}

function getTypeName(type: number): string {
  switch (type) {
    case MSG: return 'request';
    case RPY: return 'response';
    case ERR: return 'error';
    case ACKMSG: case ACKRPY: return 'ack';
    default: return 'unknown';
  }
}

/** Decode a base64 string to Uint8Array */
function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Parse a single raw WS frame into a BLIP frame structure */
export function parseBlipFrame(frame: RawFrame): BlipFrame | null {
  if (!frame.isBinary || !frame.payload) return null;

  let data: Uint8Array;
  try {
    data = base64ToBytes(frame.payload);
  } catch {
    return null;
  }

  if (data.length < 2) return null; // need at least msgNum + flags varints

  try {
    let offset = 0;
    const [messageNumber, mnBytes] = readVarint(data, offset);
    offset += mnBytes;

    const [flags, fBytes] = readVarint(data, offset);
    offset += fBytes;

    const type = flags & FLAG_TYPE_MASK;

    // Strip CRC32 (last 4 bytes) if present
    const bodyEnd = data.length >= offset + 4 ? data.length - 4 : data.length;
    const propertiesAndBody = data.slice(offset, bodyEnd);

    return {
      messageNumber,
      type,
      compressed: !!(flags & FLAG_COMPRESSED),
      decompressedOk: false,
      urgent: !!(flags & FLAG_URGENT),
      noreply: !!(flags & FLAG_NOREPLY),
      moreComing: !!(flags & FLAG_MORECOMING),
      propertiesAndBody,
      rawFrame: frame,
    };
  } catch {
    return null;
  }
}

/**
 * Decompress compressed BLIP frames using a shared zlib context per direction.
 * BLIP uses a running deflate stream — each compressed frame is a continuation
 * of the same deflate context. We process frames chronologically and maintain
 * a pako.Inflate instance per direction (send/receive).
 *
 * On success, replaces frame.propertiesAndBody with decompressed data and
 * sets frame.decompressedOk = true. On failure, leaves the frame unchanged.
 *
 * Uses pako's public onData callback plus Z_SYNC_FLUSH (not strm.output/
 * total_out) to read intermediate inflate results. pako 2.x only populates
 * .result on Z_FINISH, so streaming reads must go through onData — pako
 * reuses/resets its internal output buffer across push() calls, so slicing
 * strm.output by cumulative total_out silently reads out of bounds (and
 * returns an empty array) once the shared stream produces more than one
 * buffer's worth of output (~64KB) — which happens quickly on a busy
 * connection and left the rest of the session undecodable. Z_SYNC_FLUSH is
 * required too: with the default Z_NO_FLUSH, pako only invokes onData once
 * its internal buffer fills completely, not after each push().
 */
function decompressBlipFrames(frames: BlipFrame[]): void {
  // Sort chronologically for correct shared-context ordering
  const sorted = [...frames].sort((a, b) => {
    const ta = new Date(a.rawFrame.timestamp).getTime();
    const tb = new Date(b.rawFrame.timestamp).getTime();
    if (ta !== tb) return ta - tb;
    return a.rawFrame.id - b.rawFrame.id;
  });

  // Track one pako.Inflate instance per direction
  const inflaters = new Map<string, pako.Inflate>();

  for (const frame of sorted) {
    if (!frame.compressed || frame.propertiesAndBody.length === 0) {
      frame.decompressedOk = !frame.compressed;
      continue;
    }

    const dir = frame.rawFrame.direction;
    let inf = inflaters.get(dir);
    if (!inf) {
      inf = new pako.Inflate({ raw: true });
      inflaters.set(dir, inf);
    }

    try {
      const chunks: Uint8Array[] = [];
      inf.onData = (chunk: Uint8Array) => { chunks.push(chunk); };

      // Feed compressed data + sync flush marker so zlib produces output
      const input = new Uint8Array(frame.propertiesAndBody.length + SYNC_FLUSH_MARKER.length);
      input.set(frame.propertiesAndBody);
      input.set(SYNC_FLUSH_MARKER, frame.propertiesAndBody.length);

      inf.push(input, pako.constants.Z_SYNC_FLUSH);

      if (inf.err) continue;

      if (chunks.length > 0) {
        const totalLen = chunks.reduce((sum, c) => sum + c.length, 0);
        const combined = new Uint8Array(totalLen);
        let off = 0;
        for (const c of chunks) { combined.set(c, off); off += c.length; }
        frame.propertiesAndBody = combined;
        frame.decompressedOk = true;
      }
    } catch {
      // decompressedOk stays false
    }
  }
}

/** Group frames by message number, direction, and type; reassemble fragmented messages */
function reassembleMessages(frames: BlipFrame[]): DecodedMessage[] {
  // Key: `${direction}-${type}-${messageNumber}`
  //
  // BLIP message numbers are assigned per-originator: each peer has its own
  // sequential counter for messages it sends as a request, and a reply
  // (RPY/ERR) is sent by the OTHER peer but tagged with the request's
  // number. That means a peer's own request #N and that same peer's reply
  // to the other side's request #N travel in the same direction carrying
  // the same message number, yet are unrelated messages — grouping by
  // direction + messageNumber alone merges them. Fragments of one physical
  // transmission always share the same type as their first fragment, so
  // including type in the key is safe and disambiguates request vs. reply.
  const groups = new Map<string, BlipFrame[]>();

  for (const frame of frames) {
    const key = `${frame.rawFrame.direction}-${frame.type}-${frame.messageNumber}`;
    const group = groups.get(key);
    if (group) {
      group.push(frame);
    } else {
      groups.set(key, [frame]);
    }
  }

  const messages: DecodedMessage[] = [];
  const decoder = new TextDecoder();

  for (const [, group] of groups) {
    const first = group[0];
    const anyDecompressFailed = first.compressed && group.some(f => f.compressed && !f.decompressedOk);

    // Concatenate all fragment payloads (already decompressed by decompressBlipFrames)
    const totalPayloadSize = group.reduce((s, f) => s + f.propertiesAndBody.length, 0);
    const fullPayload = new Uint8Array(totalPayloadSize);
    let payloadOffset = 0;
    for (const f of group) {
      fullPayload.set(f.propertiesAndBody, payloadOffset);
      payloadOffset += f.propertiesAndBody.length;
    }

    // Parse properties and body
    let properties: Record<string, string> = {};
    let body: string | null = null;
    let bodySize = 0;

    if (anyDecompressFailed) {
      bodySize = fullPayload.length;
      body = `[compressed - ${bodySize} bytes]`;
    } else {
      try {
        const [props, propsEnd] = parseProperties(fullPayload);
        properties = props;

        if (propsEnd < fullPayload.length) {
          const bodyData = fullPayload.slice(propsEnd);
          bodySize = bodyData.length;
          try {
            body = decoder.decode(bodyData);
          } catch {
            body = `[binary - ${bodySize} bytes]`;
          }
        }
      } catch {
        bodySize = fullPayload.length;
        try {
          body = decoder.decode(fullPayload);
        } catch {
          body = `[binary - ${bodySize} bytes]`;
        }
      }
    }

    messages.push({
      messageNumber: first.messageNumber,
      type: getTypeName(first.type),
      typeLabel: getTypeLabel(first.type),
      direction: first.rawFrame.direction,
      properties,
      body,
      bodySize,
      timestamp: first.rawFrame.timestamp,
      flags: parseFlags(
        (first.compressed ? FLAG_COMPRESSED : 0) |
        (first.urgent ? FLAG_URGENT : 0) |
        (first.noreply ? FLAG_NOREPLY : 0)
      ),
      rawFrameIds: group.map(f => f.rawFrame.id),
    });
  }

  // Sort by timestamp then message number
  messages.sort((a, b) => {
    const ta = new Date(a.timestamp).getTime();
    const tb = new Date(b.timestamp).getTime();
    if (ta !== tb) return ta - tb;
    return a.messageNumber - b.messageNumber;
  });

  return messages;
}

export const blipDecoder: ProtocolDecoder = {
  id: 'blip',
  name: 'BLIP (Couchbase Sync)',

  detect(headers: Record<string, string>): boolean {
    // Check Sec-WebSocket-Protocol header (case-insensitive key lookup)
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === 'sec-websocket-protocol') {
        return value.toUpperCase().includes('BLIP');
      }
    }
    return false;
  },

  decodeFrames(frames: RawFrame[]): DecodedMessage[] {
    const blipFrames: BlipFrame[] = [];
    const errorMessages: DecodedMessage[] = [];

    for (const frame of frames) {
      if (!frame.isBinary) {
        // Text frames in BLIP connections - pass through as-is
        errorMessages.push({
          messageNumber: 0,
          type: 'unknown',
          typeLabel: 'TXT',
          direction: frame.direction,
          properties: {},
          body: frame.payload,
          bodySize: frame.payloadSize,
          timestamp: frame.timestamp,
          flags: [],
          rawFrameIds: [frame.id],
          error: 'Text frame in BLIP connection',
        });
        continue;
      }

      const parsed = parseBlipFrame(frame);
      if (parsed) {
        blipFrames.push(parsed);
      } else {
        errorMessages.push({
          messageNumber: 0,
          type: 'unknown',
          typeLabel: '???',
          direction: frame.direction,
          properties: {},
          body: null,
          bodySize: frame.payloadSize,
          timestamp: frame.timestamp,
          flags: [],
          rawFrameIds: [frame.id],
          error: 'Failed to parse BLIP frame',
        });
      }
    }

    decompressBlipFrames(blipFrames);
    const reassembled = reassembleMessages(blipFrames);
    return [...reassembled, ...errorMessages].sort((a, b) => {
      const ta = new Date(a.timestamp).getTime();
      const tb = new Date(b.timestamp).getTime();
      return ta - tb;
    });
  },
};
