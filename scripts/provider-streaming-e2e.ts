import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { AgentClient } from "../src/backend/agent-client";
import { runCauseEffect } from "../src/backend/effect-boundary";
import { NO_PROVIDER_CREDENTIALS, requireProviderDriver } from "../src/backend/provider-drivers";
import { installFakeAgent, startThread } from "./provider-fakes/host";
import { type StreamChunk, StreamingCollector } from "./provider-fakes/streaming-collector";

const root = await mkdtemp(join(tmpdir(), "openbot-streaming-"));
const out = resolve(import.meta.dirname, "../.openbot-build/provider-conformance-e2e/streaming-report.json");
const chunks: StreamChunk[] = [
  { channel: "reasoning", text: "Think one. " },
  { channel: "reasoning", text: "Think two. " },
  { channel: "text", text: "Answer one. " },
  { channel: "text", text: "Answer two." },
];
const report: { passed: boolean; negativeRejected: boolean; failure?: string } = {
  passed: false,
  negativeRejected: false,
};

function assertIncremental(collector: StreamingCollector, count: number): void {
  assert.equal(collector.status, null, "The turn must remain open until the chunk is observed");
  assert.deepEqual(collector.chunks, chunks.slice(0, count));
}

async function scenario(negative: boolean, failAt?: "setup" | "midstream"): Promise<void> {
  const path = join(root, negative ? "negative.sock" : "positive.sock");
  const server = createServer();
  let socket: Socket | undefined;
  let client: AgentClient | undefined;
  let collector: StreamingCollector | undefined;
  let pid: number | undefined;
  let listeners: number | null = null;
  let connectionTimer: ReturnType<typeof setTimeout> | undefined;
  let rejectConnection: ((error: Error) => void) | undefined;
  const connected = new Promise<Socket>((resolveSocket, reject) => {
    rejectConnection = reject;
    connectionTimer = setTimeout(() => reject(new Error("Fake connection deadline exceeded")), 5000);
    server.once("connection", (accepted) => {
      socket = accepted;
      clearTimeout(connectionTimer);
      accepted.pause();
      resolveSocket(accepted);
    });
    server.once("error", reject);
  });
  connected.catch(() => undefined);
  try {
    await new Promise<void>((done, fail) => server.listen(path, done).once("error", fail));
    if (failAt === "setup") throw new Error("controlled setup failure");
    const executable = join(root, negative ? "negative" : "positive", "opencode");
    await installFakeAgent(executable, "streaming", {
      FAKE_STREAM_SOCKET: path,
      FAKE_STREAM_DELAY: negative ? "1" : "0",
    });
    client = requireProviderDriver("opencode").createClient(
      { executable, version: "99.0.0", source: "managed" },
      5000,
      NO_PROVIDER_CREDENTIALS,
    );
    listeners = client instanceof EventEmitter ? client.listenerCount("notification") : null;
    client.start();
    const thread = await startThread(client, { cwd: root });
    collector = new StreamingCollector(client, thread);
    const start = runCauseEffect(
      client.request(
        "turn/start",
        {
          threadId: thread,
          input: [{ type: "text", text: "hello", text_elements: [] }],
        },
        (value) => value,
      ),
    );
    start.catch(() => undefined);
    const connection = await connected;
    const lines = createInterface({ input: connection });
    const iterator = lines[Symbol.asyncIterator]();
    const nextLine = async (): Promise<string> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          iterator.next(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("Fake acknowledgment deadline exceeded")), 5000);
          }),
        ]);
        if (result.done) throw new Error("Fake connection closed before acknowledgment");
        return result.value;
      } finally {
        clearTimeout(timer);
      }
    };
    connection.resume();
    pid = Number(await nextLine());
    assert.ok(Number.isInteger(pid) && pid > 0);
    await start;
    for (const [index, chunk] of chunks.entries()) {
      connection.write(`${JSON.stringify({ kind: chunk.channel, text: chunk.text })}\n`);
      assert.equal(await nextLine(), "accepted");
      if (!negative) {
        await collector.waitFor(() => (collector?.chunks.length ?? 0) > index || collector?.status !== null);
        assertIncremental(collector, index + 1);
        if (failAt === "midstream") throw new Error("controlled midstream failure");
      }
    }
    if (negative) {
      assert.equal(collector.status, null);
      assert.deepEqual(collector.chunks, []);
      const current = collector;
      assert.throws(() => assertIncremental(current, 1), assert.AssertionError);
      report.negativeRejected = true;
    }
    connection.write(`${JSON.stringify({ kind: "complete" })}\n`);
    await collector.waitFor(() => collector?.status !== null);
    assert.equal(collector.status, "completed");
    assert.deepEqual(collector.chunks, chunks);
    assert.deepEqual(collector.completedText, ["Answer one. Answer two."]);
    lines.close();
  } finally {
    clearTimeout(connectionTimer);
    rejectConnection?.(new Error("Scenario closed"));
    collector?.close();
    socket?.destroy();
    try {
      if (client) await runCauseEffect(client.stop());
    } finally {
      if (server.listening)
        await new Promise<void>((done, fail) => server.close((error) => (error ? fail(error) : done())));
    }
    if (listeners !== null && client instanceof EventEmitter)
      assert.equal(client.listenerCount("notification"), listeners);
    if (pid) {
      const processId = pid;
      assert.throws(() => process.kill(processId, 0), { code: "ESRCH" });
    }
  }
}

try {
  await scenario(false);
  await scenario(true);
  await assert.rejects(scenario(false, "setup"), /controlled setup failure/);
  await assert.rejects(scenario(false, "midstream"), /controlled midstream failure/);
  report.passed = true;
} catch (error) {
  report.failure = error instanceof Error ? error.message : String(error);
  throw error;
} finally {
  await rm(root, { recursive: true, force: true });
  await mkdir(resolve(out, ".."), { recursive: true });
  await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
}
