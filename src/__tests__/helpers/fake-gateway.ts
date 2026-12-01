import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const OPCODE_TEXT = 1;
const OPCODE_CLOSE = 8;

export interface FakeGateway {
  url: string;
  /** The `params` of every connect request answered so far. */
  handshakes: Record<string, unknown>[];
  /** How many connections are open now. */
  connectionCount: () => number;
  /** From now on, leave connect requests unanswered. */
  holdHandshakes: () => void;
  /** Cut every connection without a close frame, as a killed gateway does. */
  cutConnections: () => void;
  close: () => Promise<void>;
}

function frame(opcode: number, payload: Buffer): Buffer {
  const header =
    payload.length < 126
      ? Buffer.from([0x80 | opcode, payload.length])
      : Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([header, payload]);
}

/** Calls `onFrame` for each complete masked frame (clients always mask). */
function readFrames(socket: Duplex, onFrame: (opcode: number, payload: Buffer) => void) {
  let buffer = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const extended = (buffer[1] & 0x7f) === 126;
      const maskAt = extended ? 4 : 2;
      if (buffer.length < maskAt + 4) return;
      const length = extended ? buffer.readUInt16BE(2) : buffer[1] & 0x7f;
      const end = maskAt + 4 + length;
      if (buffer.length < end) return;
      const mask = buffer.subarray(maskAt, maskAt + 4);
      const payload = Buffer.from(buffer.subarray(maskAt + 4, end));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      const opcode = buffer[0] & 0x0f;
      buffer = buffer.subarray(end);
      onFrame(opcode, payload);
    }
  });
}

/**
 * A gateway on a real socket, for what a mocked WebSocket cannot show: which
 * events the runtime's own WebSocket fires when a connection ends. Speaks
 * RFC 6455 itself, because the tests also run without the optional `ws`.
 * Answers `connect` and nothing else.
 */
export async function startFakeGateway(): Promise<FakeGateway> {
  const sockets = new Set<Duplex>();
  const handshakes: Record<string, unknown>[] = [];
  const server = createServer();
  let held = false;

  server.on("upgrade", (request, socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});

    const accept = createHash("sha1")
      .update(request.headers["sec-websocket-key"] + WS_GUID)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const send = (message: object) =>
      socket.write(frame(OPCODE_TEXT, Buffer.from(JSON.stringify(message))));

    readFrames(socket, (opcode, payload) => {
      if (opcode === OPCODE_CLOSE) {
        socket.end(frame(OPCODE_CLOSE, payload));
      } else if (opcode === OPCODE_TEXT) {
        const message = JSON.parse(payload.toString());
        if (message.method !== "connect") return;
        handshakes.push(message.params);
        if (held) return;
        send({
          type: "res",
          id: message.id,
          ok: true,
          payload: { type: "hello-ok", protocol: 4, policy: { tickIntervalMs: 15000 } },
        });
      }
    });
    send({ type: "event", event: "connect.challenge", payload: { nonce: "n", ts: Date.now() } });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  const cutConnections = () => {
    for (const socket of sockets) socket.destroy();
  };
  return {
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
    handshakes,
    connectionCount: () => sockets.size,
    holdHandshakes: () => {
      held = true;
    },
    cutConnections,
    close: () => {
      cutConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
