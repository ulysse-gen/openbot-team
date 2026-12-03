import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCauseEffect } from "../src/backend/effect-boundary";
import { NO_PROVIDER_CREDENTIALS, requireProviderDriver } from "../src/backend/provider-drivers";
import { installFakeAgent, startThread } from "./provider-fakes/host";
import { type StreamChunk, StreamingCollector } from "./provider-fakes/streaming-collector";

const root = await mkdtemp(join(tmpdir(), "openbot-streaming-"));
const out = resolve(import.meta.dirname, "../.openbot-build/provider-streaming-e2e/report.json");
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

async function scenario(negative: boolean, failEarly = false): Promise<void> {
  const path = join(root, negative ? "negative.sock" : "positive.sock");
  const server = createServer();
  const connected = new Promise<Socket>((resolveSocket, reject) => {
    const timer = setTimeout(() => reject(new Error("Fake connection deadline exceeded")), 5000);
    server.once("connection", (socket) => {
      clearTimeout(timer);
      socket.pause();
      resolveSocket(socket);
    });
    server.once("error", reject);
  });
  connected.catch(() => undefined);
  await new Promise<void>((done, fail) => server.listen(path, done).once("error", fail));
  const executable = join(root, negative ? "negative" : "positive", "opencode");
  await installFakeAgent(executable, "streaming", {
    FAKE_STREAM_SOCKET: path,
    FAKE_STREAM_DELAY: negative ? "1" : "0",
  });
  const client = requireProviderDriver("opencode").createClient(
    { executable, version: "99.0.0", source: "managed" },
    5000,
    NO_PROVIDER_CREDENTIALS,
  );
  client.start();
  let collector: StreamingCollector | undefined;
  let socket: Socket | undefined;
  let pid: number | undefined;
  const listeners = client instanceof EventEmitter ? client.listenerCount("notification") : null;
  try {
    const thread = await startThread(client, { cwd: root });
    collector = new StreamingCollector(client, thread);
    const start = runCauseEffect(
      client.request(
        "turn/start",
        { threadId: thread, input: [{ type: "text", text: "hello", text_elements: [] }] },
        (value) => value,
      ),
    );
    socket = await connected;
    const readyEvent = once(socket, "data", { signal: AbortSignal.timeout(5000) });
    socket.resume();
    const [ready] = await readyEvent;
    pid = Number(ready.toString().trim());
    assert.ok(Number.isInteger(pid) && pid > 0);
    await start;
    if (negative) {
      for (const chunk of chunks) socket.write(`${JSON.stringify({ kind: chunk.channel, text: chunk.text })}\n`);
      socket.write(`${JSON.stringify({ kind: "complete" })}\n`);
      await collector.waitFor(() => collector?.status !== null);
      const current = collector;
      assert.deepEqual(current.chunks, []);
      assert.throws(() => assertIncremental(current, 1));
      report.negativeRejected = true;
    } else {
      for (const [index, chunk] of chunks.entries()) {
        socket.write(`${JSON.stringify({ kind: chunk.channel, text: chunk.text })}\n`);
        await collector.waitFor(() => (collector?.chunks.length ?? 0) > index || collector?.status !== null);
        assertIncremental(collector, index + 1);
        if (failEarly) throw new Error("controlled failure");
      }
      socket.write(`${JSON.stringify({ kind: "complete" })}\n`);
      await collector.waitFor(() => collector?.status !== null);
      assert.equal(collector.status, "completed");
      assert.deepEqual(collector.chunks, chunks);
      assert.deepEqual(collector.completedText, ["Answer one. Answer two."]);
    }
  } finally {
    collector?.close();
    socket?.destroy();
    await runCauseEffect(client.stop());
    await new Promise<void>((done) => server.close(() => done()));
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
  await assert.rejects(scenario(false, true), /controlled failure/);
  report.passed = true;
} catch (error) {
  report.failure = error instanceof Error ? error.message : String(error);
  throw error;
} finally {
  await rm(root, { recursive: true, force: true });
  await mkdir(resolve(out, ".."), { recursive: true });
  await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
}
