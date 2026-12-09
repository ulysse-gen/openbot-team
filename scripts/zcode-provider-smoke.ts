import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { isDynamicRecord } from "@openbot/contracts/runtime-values";
import { Effect } from "effect";
import { COMPACTION_LANGUAGE_REMINDER } from "../src/backend/agent/openbot-personality";
import { resolveZCodeCli } from "../src/backend/cli";
import { confineZCodeProfile } from "../src/backend/process-confinement";
import type { ProcessLaunch } from "../src/backend/process-launch";
import { decodeRecordResponse } from "../src/backend/protocol";
import { ZCodeAgentClient } from "../src/backend/zcode-client";

const cli = await Effect.runPromise(resolveZCodeCli());
const root = mkdtempSync(join(tmpdir(), "openbot-zcode-smoke-"));
const state = join(root, "profile");
const workspace = join(root, "workspace");
mkdirSync(state);
mkdirSync(workspace);
const checks: string[] = [];
const requests: { tools?: unknown[]; messages?: unknown[] }[] = [];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    requests.push(await request.json());
    const body = [
      { delta: { role: "assistant", content: "ZCode smoke OK" }, finish_reason: null },
      { delta: {}, finish_reason: "stop" },
    ]
      .map(
        (choice) =>
          `data: ${JSON.stringify({ id: "smoke", object: "chat.completion.chunk", created: 1, model: "GLM-5.2", choices: [{ index: 0, ...choice }] })}\n\n`,
      )
      .join("");
    return new Response(`${body}data: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
  },
});
const configPath = join(state, "provider.json");
const credentialsPath = join(root, "assigned-credentials.json");
const ref = { providerId: "smoke", modelId: "GLM-5.2" };
writeFileSync(
  configPath,
  JSON.stringify({
    schemaVersion: 1,
    config: {
      providerConfigRules: {
        providerRules: [
          {
            providerId: ref.providerId,
            templateId: null,
            providerName: "Smoke",
            enabled: true,
            config: {
              group: "standard-personal",
              logo: null,
              access: {
                type: "api-key",
                apiKey: "local-smoke-fixture",
                apiKeyManagementUrl: "https://example.invalid",
              },
              api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${server.port}/v1`, headers: {} },
              personalModelIds: [ref.modelId],
              modelOrder: [ref.modelId],
              visibility: "visible",
            },
          },
        ],
      },
      modelConfigRules: {
        providerModelRules: [],
        manualProviderModelRules: [
          {
            ...ref,
            config: {
              enabled: true,
              properties: {
                contextWindow: 200000,
                inputFormat: { supportsImage: false, supportsVideo: false, supportsPdf: false },
                supportsJsonSchemaOutput: false,
                supportsNativeWebSearch: false,
                supportsMidConversationSystem: false,
              },
              optionSpecs: { maxOutputTokens: { max: 4096 }, reasoningLevel: { values: ["disabled"], map: "{}" } },
            },
          },
        ],
      },
      providerOrder: [ref.providerId],
      defaultModelSelection: { ...ref, options: { reasoningLevel: "disabled" } },
    },
  }),
);
const client = new ZCodeAgentClient(cli, {
  requestTimeoutMs: 20000,
  env: {
    ZCODE_DATA_BASE_DIR: state,
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: configPath,
    ZCODE_CLI_CREDENTIALS_FILE: credentialsPath,
    TMPDIR: state,
  },
  confine: (target) => confineZCodeProfile(target, state),
  providerStateDirectory: state,
  profileGeneration: true,
  removeProviderStateDirectoryOnStop: true,
});
const rpc = (method: string, params: unknown) =>
  Effect.runPromise(client.request(method, params, decodeRecordResponse, 20000));
try {
  const marker = join(workspace, "marker");
  const privateMarker = join(state, "marker");
  writeFileSync(marker, "original");
  const shell = confineZCodeProfile(
    {
      command: "/bin/sh",
      args: [
        "-c",
        'test "$(cat "$1")" = original && ! (printf changed >> "$1") 2>/dev/null && printf ok > "$2"',
        "sh",
        marker,
        privateMarker,
      ],
      windowsVerbatimArguments: false,
    },
    state,
  );
  execFileSync(shell.command, shell.args);
  assert.ok(existsSync(privateMarker));
  assert.equal(await Bun.file(marker).text(), "original");
  checks.push("workspace read-only and profile state writable");
  client.start();

  const started = await rpc("thread/start", {
    cwd: workspace,
    model: ref.modelId,
    effort: "none",
    ephemeral: true,
    persistSession: false,
    sandbox: "read-only",
    approvalPolicy: "never",
    dynamicTools: [],
  });
  const threadId = decodeRecordResponse(started.thread).id;
  assert.equal(typeof threadId, "string");
  checks.push("selected real runtime registry model");
  const result = Promise.withResolvers<string>();
  const signal = AbortSignal.timeout(30000);
  signal.addEventListener("abort", () => result.reject(signal.reason), { once: true });
  let reply = "";
  client.on("notification", (notice) => {
    if (!isDynamicRecord(notice.params)) return;
    if (notice.method === "item/agentMessage/delta") reply += String(notice.params.delta);
    if (notice.method === "turn/completed") result.resolve(String(decodeRecordResponse(notice.params.turn).status));
  });
  await rpc("turn/start", {
    threadId,
    model: ref.modelId,
    effort: "none",
    input: [{ type: "text", text: "Reply with a short answer." }],
  });
  assert.equal(await result.promise, "completed");
  assert.equal(reply, "ZCode smoke OK");
  assert.ok(requests.length > 0);
  assert.ok(requests.every((request) => (request.tools?.length ?? 0) === 0));
  assert.match(JSON.stringify(requests), /plan mode/iu);
  checks.push("profile turn completed with planning enabled and no model tools");
  writeFileSync(
    credentialsPath,
    JSON.stringify({
      "oauth:active_provider": "zai_cn",
      "oauth:zai:access_token": "fixture-inactive",
      "oauth:zai_cn:access_token": "fixture-active",
    }),
    { mode: 0o600 },
  );
  const networkFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      assert.equal(String(input), "https://open.bigmodel.cn/api/monitor/usage/quota/limit");
      assert.equal(new Headers(init?.headers).get("Authorization"), "fixture-active");
      return Response.json({
        code: 200,
        data: {
          limits: [
            { type: "CREDIT_LIMIT", unit: 3, percentage: 1 },
            { type: "CREDIT_LIMIT", unit: 6, percentage: 17 },
          ],
        },
      });
    },
    { preconnect: networkFetch.preconnect },
  );
  try {
    assert.equal(decodeRecordResponse((await rpc("account/read", {})).account).type, "zcode");
    const { rateLimits } = await rpc("account/rateLimits/read", {});
    const windows = decodeRecordResponse(rateLimits);
    assert.equal(decodeRecordResponse(windows.primary).windowDurationMins, 300);
    assert.equal(decodeRecordResponse(windows.secondary).windowDurationMins, 10080);
    rmSync(credentialsPath);
    assert.equal((await rpc("account/rateLimits/read", {})).rateLimits, null);
    checks.push("configured credentials select the active quota and sign-out clears it");
  } finally {
    globalThis.fetch = networkFetch;
  }
  const relay: FastCompactionRelay = {
    rejectSubscription: false,
    rejectNextSend: false,
    closed: false,
    sends: 0,
    sentContents: [],
  };
  const regular = new ZCodeAgentClient(cli, {
    requestTimeoutMs: 20000,
    env: { HOME: state, ZCODE_DATA_BASE_DIR: state, ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: configPath },
    providerStateDirectory: join(root, "regular"),
    launchProcess: (options) => bufferFastCompaction(options, relay),
  });
  const regularRpc = (method: string, params: unknown) =>
    Effect.runPromise(regular.request(method, params, decodeRecordResponse, 12000));
  try {
    regular.start();
    const agentContext = "ZCode smoke agent context";
    const baseInstructions = "ZCode smoke base developer instructions sentinel";
    const opened = await regularRpc("thread/start", {
      cwd: workspace,
      model: ref.modelId,
      agentContext,
      developerInstructions: baseInstructions,
    });
    const regularId = decodeRecordResponse(opened.thread).id;
    const finished = Promise.withResolvers<string>();
    const bound = AbortSignal.timeout(20000);
    bound.addEventListener("abort", () => finished.reject(bound.reason), { once: true });
    regular.on("notification", (notice) => {
      if (notice.method === "turn/completed" && isDynamicRecord(notice.params))
        finished.resolve(String(decodeRecordResponse(notice.params.turn).status));
    });
    await regularRpc("turn/start", {
      threadId: regularId,
      model: ref.modelId,
      effort: "none",
      input: [{ type: "text", text: "Summarize this turn." }],
    });
    assert.equal(await finished.promise, "completed");
    const firstContent = relay.sentContents.at(-1) ?? "";
    assert.ok(firstContent.includes(agentContext));
    assert.ok(firstContent.includes(baseInstructions));
    checks.push("base instructions and agent context delivered before compaction");
    await Effect.runPromise(
      regular
        .request("thread/compact/start", { threadId: regularId }, decodeRecordResponse)
        .pipe(Effect.timeout("20 seconds")),
    );
    checks.push("fast native compaction completed with idle snapshots");
    relay.rejectNextSend = true;
    await assert.rejects(
      regularRpc("turn/start", {
        threadId: regularId,
        model: ref.modelId,
        effort: "none",
        input: [{ type: "text", text: "This send is rejected after compaction." }],
      }),
    );
    const rejectedContent = relay.sentContents.at(-1) ?? "";
    assert.ok(rejectedContent.includes(baseInstructions));
    assert.ok(rejectedContent.includes(agentContext));
    assert.ok(rejectedContent.includes(COMPACTION_LANGUAGE_REMINDER));
    checks.push("rejected first send after compaction carries base instructions, agent context and reminder");
    const retryFinished = Promise.withResolvers<string>();
    const retryBound = AbortSignal.timeout(20000);
    retryBound.addEventListener("abort", () => retryFinished.reject(retryBound.reason), { once: true });
    regular.on("notification", (notice) => {
      if (notice.method === "turn/completed" && isDynamicRecord(notice.params))
        retryFinished.resolve(String(decodeRecordResponse(notice.params.turn).status));
    });
    await regularRpc("turn/start", {
      threadId: regularId,
      model: ref.modelId,
      effort: "none",
      input: [{ type: "text", text: "Retry the prompt after the rejected send." }],
    });
    assert.equal(await retryFinished.promise, "completed");
    const retryContent = relay.sentContents.at(-1) ?? "";
    assert.ok(retryContent.includes(baseInstructions));
    assert.ok(retryContent.includes(agentContext));
    assert.ok(retryContent.includes(COMPACTION_LANGUAGE_REMINDER));
    checks.push("base instructions survive a rejected send and retry after compaction");
    const savedThreadId = String(regularId);
    await Effect.runPromise(regular.releaseThread(savedThreadId));
    const unavailableModel = "GLM-5.4";
    const unavailableError = (error: unknown) =>
      isDynamicRecord(error) &&
      error.cause instanceof Error &&
      error.cause.message === `ZCode does not have a usable provider for ${unavailableModel}.`;
    await assert.rejects(
      regularRpc("thread/resume", { cwd: workspace, threadId: savedThreadId, model: unavailableModel }),
      unavailableError,
    );
    await regularRpc("thread/resume", { cwd: workspace, threadId: savedThreadId, model: ref.modelId });
    const resumeRequests = requests.length;
    const resumeSends = relay.sends;
    const rejectedPrompt = {
      threadId: savedThreadId,
      model: unavailableModel,
      input: [{ type: "text", text: "This prompt must not be sent." }],
    };
    for (const method of ["turn/start", "turn/steer"]) {
      await assert.rejects(regularRpc(method, rejectedPrompt), unavailableError);
      assert.equal(regular.imageInput(savedThreadId), false);
    }
    assert.equal(requests.length, resumeRequests);
    assert.equal(relay.sends, resumeSends);
    checks.push("unavailable image model rejected on resume and open turns without prompt or local model change");
    relay.rejectSubscription = true;
    await assert.rejects(regularRpc("thread/start", { cwd: workspace, model: ref.modelId }));
    assert.equal(relay.closed, true);
    checks.push("subscription failure closed the new native session");
  } finally {
    await Effect.runPromise(regular.stop());
  }
  for (const plan of ["start", "coding"] as const) {
    await verifyPlanCatalog(plan);
    checks.push(`native disabledReason filters the ${plan} plan catalog before deduplication`);
  }
  checks.push("client.stop terminated the live app-server after invalid NDJSON");
  await Effect.runPromise(client.releaseThread(String(threadId)));
  await Effect.runPromise(client.stop());
  assert.equal(existsSync(state), false);
  checks.push("client.stop removed profile state before fixture cleanup");
} finally {
  try {
    await Effect.runPromise(client.stop());
  } finally {
    await server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}
mkdirSync(".openbot-build", { recursive: true });
writeFileSync(".openbot-build/zcode-provider-smoke.json", JSON.stringify({ version: cli.version, checks }, null, 2));
process.stdout.write(`${checks.join("\n")}\n`);

interface FastCompactionRelay {
  rejectSubscription: boolean;
  rejectNextSend: boolean;
  closed: boolean;
  sends: number;
  sentContents: string[];
}

function bufferFastCompaction(
  options: Parameters<ProcessLaunch>[0],
  relay: FastCompactionRelay,
): ReturnType<ProcessLaunch> {
  const child = spawn(options.command, options.args, { env: options.env, stdio: ["pipe", "pipe", "pipe"] });
  const input = new PassThrough();
  const forwarded = new PassThrough();
  const output = new PassThrough();
  const forward = (message: unknown) => output.write(`${JSON.stringify(message)}\n`);
  input.on("data", (chunk: Buffer) => {
    const message = decodeRecordResponse(JSON.parse(chunk.toString("utf8")));
    if (message.method === "session/send") {
      relay.sends += 1;
      const content = isDynamicRecord(message.params) ? message.params.content : null;
      if (typeof content === "string") relay.sentContents.push(content);
      if (relay.rejectNextSend) {
        relay.rejectNextSend = false;
        forward({ id: message.id, error: { code: -32603, message: "Smoke rejected send" } });
        return;
      }
    }
    forwarded.write(chunk);
  });
  input.on("end", () => forwarded.end());
  forwarded.pipe(child.stdin);
  const lines = createInterface({ input: child.stdout });
  let compactReply: ReturnType<typeof decodeRecordResponse> | null = null;
  let compactTurnId: unknown;
  let compactFinished = false;
  let hideNextRead = false;
  let subscriptionRejected = false;
  lines.on("line", (line) => {
    const message = decodeRecordResponse(JSON.parse(line));
    const result = isDynamicRecord(message.result) ? message.result : null;
    if (relay.rejectSubscription && result?.sessionId && Array.isArray(result.events)) {
      subscriptionRejected = true;
      forward({ id: message.id, error: { code: -32603, message: "Smoke subscription failure" } });
      return;
    }
    if (subscriptionRejected && result?.closed === true) relay.closed = true;
    const event = isDynamicRecord(message.params) ? message.params : null;
    const payload = isDynamicRecord(event?.payload) ? event.payload : null;
    if (message.method === "session/event" && event) {
      if (event.type === "turn.started" && payload?.input === "/compact") compactTurnId = event.turnId;
      if (event.type === "turn.completed" && compactTurnId && event.turnId === compactTurnId) compactFinished = true;
    }
    if (result?.compact && isDynamicRecord(result.snapshot)) {
      compactReply = { ...message, result: { ...result, snapshot: { ...result.snapshot, runtime: {} } } };
      if (!compactFinished) return;
    } else {
      if (hideNextRead && result?.runtime) {
        hideNextRead = false;
        forward({ ...message, result: { ...result, runtime: {} } });
      } else {
        forward(message);
      }
    }
    if (compactFinished && compactReply) {
      hideNextRead = true;
      forward(compactReply);
      compactReply = null;
    }
  });
  return Object.assign(child, { stdin: input, stdout: output });
}

async function verifyPlanCatalog(plan: "start" | "coding"): Promise<void> {
  const start = "account:zai-start-plan";
  const coding = "account:zai-individual-coding-plan";
  const active = plan === "start" ? start : coding;
  const inactive = plan === "start" ? coding : start;
  const models = ["GLM-5.2", "GLM-5-Turbo"];
  let child: ChildProcessWithoutNullStreams | undefined;
  const output = new PassThrough();
  const client = new ZCodeAgentClient(cli, {
    requestTimeoutMs: 20000,
    env: { HOME: state, ZCODE_DATA_BASE_DIR: state, ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: configPath },
    providerStateDirectory: join(root, plan),
    launchProcess(options) {
      const process = spawn(options.command, options.args, { env: options.env, stdio: ["pipe", "pipe", "pipe"] });
      const lines = createInterface({ input: process.stdout });
      lines.on("line", (line) => {
        const message = decodeRecordResponse(JSON.parse(line));
        const result = isDynamicRecord(message.result) ? message.result : null;
        const settings = isDynamicRecord(result?.settings) ? result.settings : null;
        if (!settings || !isDynamicRecord(settings.model)) {
          output.write(`${line}\n`);
          return;
        }
        const available = [
          ...models.map((modelId) => ({
            ref: { providerId: inactive, modelId },
            label: `${inactive}/${modelId}`,
            disabledReason: "Plan is unavailable",
          })),
          {
            ref: { providerId: inactive, modelId: "GLM-5.3" },
            label: "GLM-5.3",
            disabledReason: "Plan is unavailable",
          },
          ...models.map((modelId) => ({ ref: { providerId: active, modelId }, label: `${active}/${modelId}` })),
        ];
        output.write(
          `${JSON.stringify({
            ...message,
            result: { ...result, settings: { ...settings, model: { current: { providerId: inactive }, available } } },
          })}\n`,
        );
      });
      child = Object.assign(process, { stdout: output });
      return child;
    },
  });
  try {
    client.start();
    const { data } = await Effect.runPromise(client.request("model/list", {}, decodeRecordResponse, 20000));
    assert.ok(Array.isArray(data));
    assert.deepEqual(
      data.map((model) => model.displayName),
      models.map((model) => `${active}/${model}`),
    );
    if (plan === "coding") {
      assert.ok(child);
      const failure = once(client, "exit", { signal: AbortSignal.timeout(10000) });
      const exited = once(child, "exit", { signal: AbortSignal.timeout(10000) });
      output.write("{invalid json}\n");
      const [error] = await failure;
      assert.match(error.message, /invalid protocol message/u);
      assert.equal(child.exitCode, null);
      assert.equal(child.signalCode, null);
      assert.throws(() => client.start(), /stop the previous/iu);
      await Effect.runPromise(client.stop());
      await exited;
    }
  } finally {
    await Effect.runPromise(client.stop());
    if (child?.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    output.end();
  }
}
