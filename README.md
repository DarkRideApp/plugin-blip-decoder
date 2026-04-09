# BLIP Protocol Decoder for DarkRide

Decodes [BLIP](https://github.com/couchbase/couchbase-lite-core/wiki/BLIP-Protocol) (Couchbase Sync Gateway) WebSocket frames in the DarkRide traffic inspector.

BLIP is the binary protocol used by Couchbase Lite to synchronize data with Couchbase Sync Gateway over WebSocket connections. This plugin decodes BLIP frames into human-readable messages showing request/response types, properties, and bodies.

## Features

- Detects BLIP protocol from `Sec-WebSocket-Protocol` header
- Decodes MSG, RPY, ERR, and ACK frame types
- Reassembles multi-frame messages (fragmentation)
- Decompresses shared-context deflate streams
- Parses BLIP properties (Profile, Content-Type, etc.)
- Displays decoded messages in the traffic inspector's WebSocket tab

## Install

```bash
cd plugins
git clone https://github.com/darkrideapp/plugin-blip-decoder.git blip-decoder
cd ..
npm install
```

Restart DarkRide. The BLIP decoder will automatically activate when Couchbase Sync Gateway WebSocket traffic is captured.

## License

MIT
