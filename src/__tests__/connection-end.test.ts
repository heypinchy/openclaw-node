import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenClawClient } from "../client";
import { startFakeGateway, type FakeGateway } from "./helpers/fake-gateway";

/**
 * Runs against the runtime's own WebSocket, because runtimes differ in what
 * they fire when a connection fails or is cut: `error` and then `close`
 * (undici 7, Node 24; `ws` on a refused connection), or only one of the two
 * (undici 6, Node 22).
 */
describe("the end of a connection, on a real socket", () => {
  let gateway: FakeGateway;
  let client: OpenClawClient;
  let events: string[];
  let tmpDir: string;

  function newClient({ maxReconnectAttempts = 100, reconnectIntervalMs = 20 } = {}) {
    client = new OpenClawClient({
      url: gateway.url,
      token: "t",
      deviceIdentityPath: join(tmpDir, "device-identity.json"),
      autoReconnect: true,
      reconnectIntervalMs,
      maxReconnectAttempts,
    });
    const heard: string[] = [];
    events = heard;
    client.on("connected", () => heard.push("connected"));
    client.on("disconnected", () => heard.push("disconnected"));
    client.on("error", (err: Error) => heard.push(`error: ${err.message}`));
    return client;
  }

  const count = (event: string) => events.filter((heard) => heard.startsWith(event)).length;
  /** Long enough for a second reconnect, armed beside the first, to show. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "openclaw-connection-end-"));
    gateway = await startFakeGateway();
  });

  afterEach(async () => {
    await client.disconnect();
    await gateway.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("reconnects once for each time the connection is cut", async () => {
    await newClient().connect();
    for (let cut = 1; cut <= 3; cut++) {
      gateway.cutConnections();
      await vi.waitFor(() => expect(count("connected")).toBe(cut + 1));
      await settle();
      expect(gateway.connectionCount()).toBe(1);
    }
    expect(gateway.handshakes).toHaveLength(4);
  });

  it("reports an established connection that is cut as disconnected, not as an error", async () => {
    await newClient().connect();
    gateway.cutConnections();
    await vi.waitFor(() => expect(count("connected")).toBe(2));
    expect(events).toEqual(["connected", "disconnected", "connected"]);
  });

  it("rejects the requests a cut connection leaves unanswered", async () => {
    await newClient().connect();
    const rejected = expect(client.request("never.answered")).rejects.toThrow(
      "Not connected to OpenClaw Gateway",
    );
    gateway.cutConnections();
    await rejected;
  });

  it("counts a refused connection as one attempt and gives up once", async () => {
    await gateway.close();
    await expect(newClient({ maxReconnectAttempts: 2 }).connect()).rejects.toThrow();
    await vi.waitFor(() => expect(count("error: Max reconnect")).toBeGreaterThan(0));
    await settle();
    expect(count("error: Max reconnect")).toBe(1);
    expect(count("disconnected")).toBe(0);
    // The first connect's error, then each retry's error and rejected connect.
    expect(count("error:") - count("error: Max reconnect")).toBe(1 + 2 * 2);
  });

  it("stays disconnected when disconnect() is called while a reconnect is due", async () => {
    await newClient({ reconnectIntervalMs: 120 }).connect();
    gateway.cutConnections();
    await vi.waitFor(() => expect(count("disconnected")).toBe(1));
    await client.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(gateway.handshakes).toHaveLength(1);
    expect(gateway.connectionCount()).toBe(0);
  });

  describe("after disconnect() and connect() in a row, when the old socket ends late", () => {
    beforeEach(async () => {
      await newClient().connect();
      await client.disconnect();
      await client.connect();
      await settle();
    });

    it("keeps the one new connection", () => {
      expect(gateway.handshakes).toHaveLength(2);
      expect(gateway.connectionCount()).toBe(1);
      expect(client.isConnected).toBe(true);
    });

    it("reports a cut of the new connection as disconnected, not as an error", async () => {
      events.length = 0;
      gateway.cutConnections();
      await vi.waitFor(() => expect(count("connected")).toBe(1));
      expect(events).toEqual(["disconnected", "connected"]);
    });
  });

  it("rejects the requests that disconnect() leaves unanswered", async () => {
    await newClient().connect();
    const rejected = expect(client.request("never.answered")).rejects.toThrow(
      "Not connected to OpenClaw Gateway",
    );
    await client.disconnect();
    await client.connect();
    await rejected;
  });

  it("reports a connection cut during the handshake as disconnected, not as an error", async () => {
    gateway.holdHandshakes();
    const connecting = newClient({ maxReconnectAttempts: 0 }).connect();
    const rejected = expect(connecting).rejects.toThrow("closed before handshake");
    await vi.waitFor(() => expect(gateway.handshakes).toHaveLength(1));
    gateway.cutConnections();
    await rejected;
    expect(count("disconnected")).toBe(1);
    expect(events.filter((event) => event.includes("connection failed"))).toEqual([]);
  });

  it("rejects connect() and reconnects even when an error listener throws", async () => {
    await gateway.close();
    newClient();
    const thrown = new Error("listener");
    client.once("error", () => {
      throw thrown;
    });
    const uncaught: unknown[] = [];
    const existing = process.listeners("uncaughtException");
    process.removeAllListeners("uncaughtException");
    process.on("uncaughtException", (err) => uncaught.push(err));
    try {
      await expect(client.connect()).rejects.toThrow();
      await vi.waitFor(() => expect(count("error:")).toBeGreaterThan(1));
    } finally {
      process.removeAllListeners("uncaughtException");
      for (const listener of existing) process.on("uncaughtException", listener);
    }
    expect(uncaught.every((err) => err === thrown)).toBe(true);
  });

  it("sends the capabilities it was given, and none by default", async () => {
    await newClient().connect();
    await client.disconnect();
    client = new OpenClawClient({
      url: gateway.url,
      deviceIdentityPath: join(tmpDir, "device-identity.json"),
      caps: ["tool-events"],
    });
    await client.connect();
    expect(gateway.handshakes.map(({ caps }) => caps)).toEqual([[], ["tool-events"]]);
  });
});
