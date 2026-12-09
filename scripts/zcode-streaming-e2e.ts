import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import type { ConversationMessage, ConversationPage } from "@openbot/contracts/ipc";
import { type DynamicRecord, isDynamicRecord } from "@openbot/contracts/runtime-values";
import type { AgentMessage } from "@openbot/ui/data";
import { Effect } from "effect";
import { createRoot, createSignal } from "solid-js";
import { MobileConversationStore } from "../apps/mobile/src/features/workspace/model/conversation-store";
import { resolveZCodeCli } from "../src/backend/cli";
import type { LaunchedProcess, ProcessLaunchOptions } from "../src/backend/process-launch";
import type { AppServerNotification } from "../src/backend/protocol";
import { decodeRecordResponse } from "../src/backend/protocol";
import { ZCodeAgentClient } from "../src/backend/zcode-client";
import { createTurnStreamHold } from "../src/renderer/src/features/conversation/turn-stream-hold";

const OUT = resolve(import.meta.dirname, "../.openbot-build/zcode-streaming-e2e");
const MODEL = "GLM-5.3-Flash";
const CREATED_AT = "2026-12-09T22:00:00.000Z";
const TIMEOUT_MS = 30_000;

interface RecordedNotification {
  at: number;
  method: string;
  params: DynamicRecord;
}

interface TextState {
  id: string;
  text: string;
  status: "streaming" | "completed";
}

interface Check {
  name: string;
  passed: boolean;
  detail?: unknown;
}

interface ScenarioResult {
  name: string;
  passed: boolean;
  checks: Check[];
  notifications?: number;
}

interface Report {
  passed: boolean;
  model: string;
  appServer: string;
  scenarios: ScenarioResult[];
  failure?: string;
}

interface TurnFixture {
  client: ZCodeAgentClient;
  log: NotificationLog;
  threadId: string;
  turnId: string;
  directory: string;
  model: { stop: () => void };
  cliVersion: string;
}

const report: Report = {
  passed: false,
  model: MODEL,
  appServer: "",
  scenarios: [],
};
await mkdir(OUT, { recursive: true });
const root = await mkdtemp(join(tmpdir(), "openbot-zcode-streaming-e2e-"));

function asRecord(value: unknown): DynamicRecord | null {
  return isDynamicRecord(value) ? value : null;
}

function stringField(record: DynamicRecord | null, key: string): string | null {
  const value = record?.[key];
  return typeof value === "string" ? value : null;
}

function itemOf(record: RecordedNotification): DynamicRecord | null {
  return asRecord(record.params.item);
}

function itemIdOf(record: RecordedNotification): string | null {
  return stringField(itemOf(record), "id") ?? stringField(record.params, "itemId");
}

function turnStatus(record: RecordedNotification | undefined): string | null {
  return stringField(asRecord(record?.params.turn), "status");
}

class NotificationLog {
  readonly records: RecordedNotification[] = [];
  readonly #client: ZCodeAgentClient;
  readonly #waiters = new Set<{
    method: string;
    predicate: (record: RecordedNotification) => boolean;
    resolve: (record: RecordedNotification) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  constructor(client: ZCodeAgentClient) {
    this.#client = client;
    client.on("notification", this.#record);
  }

  #record = (notice: AppServerNotification): void => {
    const record: RecordedNotification = {
      at: Date.now(),
      method: notice.method,
      params: asRecord(notice.params) ?? {},
    };
    this.records.push(record);
    for (const waiter of [...this.#waiters]) {
      if (record.method !== waiter.method || !waiter.predicate(record)) continue;
      clearTimeout(waiter.timer);
      this.#waiters.delete(waiter);
      waiter.resolve(record);
    }
  };

  waitFor(
    method: string,
    predicate: (record: RecordedNotification) => boolean = () => true,
    timeoutMs = TIMEOUT_MS,
  ): Promise<RecordedNotification> {
    const existing = this.records.find((record) => record.method === method && predicate(record));
    if (existing) return Promise.resolve(existing);
    return new Promise((resolvePromise, reject) => {
      const waiter = {
        method,
        predicate,
        resolve: resolvePromise,
        timer: setTimeout(() => {
          this.#waiters.delete(waiter);
          reject(new Error(`Timed out waiting for ${method}.`));
        }, timeoutMs),
      };
      this.#waiters.add(waiter);
    });
  }

  close(): void {
    this.#client.off("notification", this.#record);
    for (const waiter of this.#waiters) clearTimeout(waiter.timer);
    this.#waiters.clear();
  }
}

interface OpenAiChoice {
  delta: {
    role?: "assistant";
    content?: string;
    reasoning_content?: string;
    tool_calls?: readonly {
      index: number;
      id: string;
      type: "function";
      function: { name: string; arguments: string };
    }[];
  };
  finish_reason: string | null;
}

function sse(choices: readonly OpenAiChoice[]): string {
  const body = choices
    .map(
      (choice) =>
        `data: ${JSON.stringify({
          id: "streaming-e2e",
          object: "chat.completion.chunk",
          created: 1,
          model: MODEL,
          choices: [{ index: 0, ...choice }],
        })}\n\n`,
    )
    .join("");
  return `${body}data: [DONE]\n\n`;
}

function textChoice(content: string): OpenAiChoice {
  return { delta: { role: "assistant", content }, finish_reason: null };
}

function toolChoice(id: string): OpenAiChoice {
  return {
    delta: {
      tool_calls: [
        {
          index: 0,
          id,
          type: "function",
          function: { name: "Bash", arguments: '{"command":"true"}' },
        },
      ],
    },
    finish_reason: null,
  };
}

type ModelMode = "progress" | "cancel" | "cancel-after-progress";

function startModel(mode: ModelMode): { url: string; stop: () => void } {
  let requestCount = 0;
  const encoder = new TextEncoder();
  const partial = (content: string, request: Request): Response => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(sse([textChoice(content)])));
        request.signal.addEventListener("abort", () => {
          try {
            controller.close();
          } catch {
            // The stream was already closed by the client abort.
          }
        });
      },
    });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requestCount += 1;
      if (mode === "cancel" && requestCount === 1) return partial("Partial progress. ", request);
      if (mode === "cancel-after-progress" && requestCount === 2) return partial("Partial progress. ", request);
      const choices: OpenAiChoice[] =
        requestCount === 1
          ? [
              { delta: { role: "assistant", reasoning_content: "Think one. " }, finish_reason: null },
              textChoice("Working one. "),
              toolChoice("call_streaming_1"),
              { delta: {}, finish_reason: "tool_calls" },
            ]
          : requestCount === 2
            ? [textChoice("Working two. "), toolChoice("call_streaming_2"), { delta: {}, finish_reason: "tool_calls" }]
            : [textChoice("Final answer."), { delta: {}, finish_reason: "stop" }];
      return new Response(sse(choices), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    stop: () => server.stop(true),
  };
}

async function writeProviderConfig(
  directory: string,
  baseUrl: string,
): Promise<{ configPath: string; credentialsPath: string }> {
  const configPath = join(directory, "provider.json");
  const credentialsPath = join(directory, "credentials.json");
  const provider = { providerId: "streaming-e2e", modelId: MODEL };
  await writeFile(
    configPath,
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: provider.providerId,
              templateId: null,
              providerName: "Streaming E2E",
              enabled: true,
              config: {
                group: "standard-personal",
                logo: null,
                access: {
                  type: "api-key",
                  apiKey: "local-streaming-e2e-fixture",
                  apiKeyManagementUrl: "https://example.invalid",
                },
                api: { type: "openai-chat-completions", baseUrl, headers: {} },
                personalModelIds: [provider.modelId],
                modelOrder: [provider.modelId],
                visibility: "visible",
              },
            },
          ],
        },
        modelConfigRules: {
          providerModelRules: [],
          manualProviderModelRules: [
            {
              ...provider,
              config: {
                enabled: true,
                properties: {
                  contextWindow: 200_000,
                  inputFormat: { supportsImage: false, supportsVideo: false, supportsPdf: false },
                  supportsJsonSchemaOutput: false,
                  supportsNativeWebSearch: false,
                  supportsMidConversationSystem: false,
                },
                optionSpecs: {
                  maxOutputTokens: { max: 4096 },
                  reasoningLevel: { values: ["disabled"], map: "{}" },
                },
              },
            },
          ],
        },
        providerOrder: [provider.providerId],
        defaultModelSelection: { ...provider, options: { reasoningLevel: "disabled" } },
      },
    }),
    { mode: 0o600 },
  );
  return { configPath, credentialsPath };
}

function proxyProcess(
  options: ProcessLaunchOptions,
  onLine: (line: string, forward: (line: string) => void, child: LaunchedProcess) => void,
): LaunchedProcess {
  const child = spawn(options.command, options.args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: options.env,
    windowsVerbatimArguments: options.windowsVerbatimArguments,
  });
  const input = new PassThrough();
  input.pipe(child.stdin);
  const output = new PassThrough();
  const lines = createInterface({ input: child.stdout });
  const launched = Object.assign(child, { stdin: input, stdout: output });
  lines.on("line", (line) => onLine(line, (forwarded) => output.write(`${forwarded}\n`), launched));
  return launched;
}

function duplicateModelComplete(options: ProcessLaunchOptions): LaunchedProcess {
  let duplicated = false;
  return proxyProcess(options, (line, forward) => {
    forward(line);
    if (duplicated) return;
    try {
      const message = JSON.parse(line);
      if (!isDynamicRecord(message)) return;
      const params = asRecord(message.params);
      if (message.method !== "session/event" || params?.type !== "session.updated") return;
      const payload = asRecord(params.payload);
      if (payload?.querySource !== "main_turn" || typeof payload.stopReason !== "string") return;
      duplicated = true;
      forward(line);
    } catch {
      // A non-JSON line is not an app-server event.
    }
  });
}

function withoutKeys(record: DynamicRecord, keys: readonly string[]): DynamicRecord {
  const omitted = new Set(keys);
  return Object.fromEntries(Object.entries(record).filter(([key]) => !omitted.has(key)));
}

function withPayload(message: DynamicRecord, payload: DynamicRecord): DynamicRecord {
  const params = asRecord(message.params);
  return params ? { ...message, params: { ...params, payload } } : message;
}

function withoutParamsKeys(message: DynamicRecord, keys: readonly string[]): DynamicRecord {
  const params = asRecord(message.params);
  return params ? { ...message, params: withoutKeys(params, keys) } : message;
}

function replayModelCompleteAfterTool(options: ProcessLaunchOptions): LaunchedProcess {
  let lastModelComplete: string | null = null;
  let replayed = false;
  return proxyProcess(options, (line, forward) => {
    try {
      const message = JSON.parse(line);
      if (!isDynamicRecord(message)) return forward(line);
      const params = asRecord(message.params);
      const payload = asRecord(params?.payload);
      if (
        message.method === "session/event" &&
        params?.type === "session.updated" &&
        payload?.querySource === "main_turn" &&
        typeof payload.stopReason === "string"
      ) {
        lastModelComplete = line;
      } else if (
        !replayed &&
        lastModelComplete &&
        message.method === "session/event" &&
        params?.type === "tool.updated"
      ) {
        replayed = true;
        forward(line);
        const replay = JSON.parse(lastModelComplete);
        if (isDynamicRecord(replay)) {
          forward(JSON.stringify(withoutParamsKeys(replay, ["seq", "eventId"])));
          return;
        }
      }
    } catch {
      // A non-JSON line is not an app-server event.
    }
    forward(line);
  });
}

function lateRequestCompletedWithoutStarted(options: ProcessLaunchOptions): LaunchedProcess {
  let starts = 0;
  let completions = 0;
  let firstCompleted: string | null = null;
  let lateInjected = false;
  let sawModelComplete = false;
  return proxyProcess(options, (line, forward) => {
    try {
      const message = JSON.parse(line);
      if (!isDynamicRecord(message)) return forward(line);
      const params = asRecord(message.params);
      const payload = asRecord(params?.payload);
      if (message.method !== "session/event" || !params) return forward(line);
      if (params.type === "session.updated" && payload) {
        if (payload.type === "model_request_started") {
          starts += 1;
          if (starts > 1) return;
        }
        if (payload.type === "model_request_completed") {
          completions += 1;
          if (completions === 1) firstCompleted = line;
          if (completions > 1) return;
        }
        if (payload.querySource === "main_turn" && typeof payload.stopReason === "string") {
          sawModelComplete = true;
        }
      }
      if (!lateInjected && sawModelComplete && firstCompleted && params.type === "tool.updated") {
        lateInjected = true;
        forward(line);
        const replay = JSON.parse(firstCompleted);
        if (isDynamicRecord(replay)) {
          forward(JSON.stringify(withoutParamsKeys(replay, ["seq", "eventId"])));
          return;
        }
        return;
      }
    } catch {
      // A non-JSON line is not an app-server event.
    }
    forward(line);
  });
}

interface ProtocolRecord {
  type: string | null;
  seq: boolean;
  eventId: boolean;
  coreType: string | null;
  requestId: string | null;
  modelComplete: boolean;
}

function protocolRecorder(): { launch: (options: ProcessLaunchOptions) => LaunchedProcess; records: ProtocolRecord[] } {
  const records: ProtocolRecord[] = [];
  return {
    records,
    launch: (options) =>
      proxyProcess(options, (line, forward) => {
        try {
          const message = JSON.parse(line);
          if (!isDynamicRecord(message)) return forward(line);
          const params = asRecord(message.params);
          const payload = asRecord(params?.payload);
          if (message.method === "session/event" && params) {
            records.push({
              type: stringField(params, "type"),
              seq: typeof params.seq === "number",
              eventId: typeof params.eventId === "string",
              coreType: stringField(payload, "type"),
              requestId: stringField(payload, "requestId"),
              modelComplete: payload?.querySource === "main_turn" && typeof payload.stopReason === "string",
            });
          }
        } catch {
          // A non-JSON line is not an app-server event.
        }
        forward(line);
      }),
  };
}

function stripAssistantMessageIds(options: ProcessLaunchOptions): LaunchedProcess {
  return proxyProcess(options, (line, forward) => {
    try {
      const message = JSON.parse(line);
      if (!isDynamicRecord(message)) return forward(line);
      const params = asRecord(message.params);
      const payload = asRecord(params?.payload);
      if (message.method === "session/event" && params?.type === "model.streaming" && payload) {
        forward(JSON.stringify(withPayload(message, withoutKeys(payload, ["assistantMessageId"]))));
        return;
      }
    } catch {
      // A non-JSON line is not an app-server event.
    }
    forward(line);
  });
}

function duplicateModelCompleteWithoutSeq(options: ProcessLaunchOptions): LaunchedProcess {
  let duplicated = false;
  return proxyProcess(options, (line, forward) => {
    try {
      const message = JSON.parse(line);
      if (!isDynamicRecord(message)) return forward(line);
      const params = asRecord(message.params);
      const payload = asRecord(params?.payload);
      if (
        !duplicated &&
        message.method === "session/event" &&
        params?.type === "session.updated" &&
        payload?.querySource === "main_turn" &&
        typeof payload.stopReason === "string"
      ) {
        duplicated = true;
        forward(line);
        forward(JSON.stringify(withoutParamsKeys(message, ["seq", "eventId"])));
        return;
      }
    } catch {
      // A non-JSON line is not an app-server event.
    }
    forward(line);
  });
}

function duplicateModelCompleteWithoutIdentity(options: ProcessLaunchOptions): LaunchedProcess {
  let duplicated = false;
  return proxyProcess(options, (line, forward) => {
    try {
      const message = JSON.parse(line);
      if (!isDynamicRecord(message)) return forward(line);
      const params = asRecord(message.params);
      const payload = asRecord(params?.payload);
      const outgoing =
        message.method === "session/event" &&
        params?.type === "session.updated" &&
        payload &&
        (payload.type === "model_request_started" || payload.type === "model_request_completed")
          ? withPayload(message, withoutKeys(payload, ["requestId"]))
          : message;
      const outgoingParams = asRecord(outgoing.params);
      const outgoingPayload = asRecord(outgoingParams?.payload);
      if (
        !duplicated &&
        message.method === "session/event" &&
        outgoingParams?.type === "session.updated" &&
        outgoingPayload?.querySource === "main_turn" &&
        typeof outgoingPayload.stopReason === "string"
      ) {
        duplicated = true;
        forward(JSON.stringify(outgoing));
        forward(JSON.stringify(withoutParamsKeys(outgoing, ["seq", "eventId"])));
        return;
      }
      forward(JSON.stringify(outgoing));
    } catch {
      // A non-JSON line is not an app-server event.
    }
  });
}

function crashOnSecondTextDelta(options: ProcessLaunchOptions): LaunchedProcess {
  let textDeltas = 0;
  return proxyProcess(options, (line, forward, child) => {
    forward(line);
    try {
      const message = JSON.parse(line);
      if (!isDynamicRecord(message)) return;
      const params = asRecord(message.params);
      const payload = asRecord(params?.payload);
      if (message.method !== "session/event" || params?.type !== "model.streaming") return;
      if (payload?.kind !== "text_delta") return;
      textDeltas += 1;
      if (textDeltas !== 2) return;
      setTimeout(() => child.kill("SIGKILL"), 20);
    } catch {
      // A non-JSON line is not an app-server event.
    }
  });
}

interface RunOptions {
  name: string;
  mode: ModelMode;
  launchProcess?: (options: ProcessLaunchOptions) => LaunchedProcess;
}

async function openTurn(options: RunOptions): Promise<TurnFixture> {
  const directory = join(root, options.name);
  const workspace = join(directory, "workspace");
  const state = join(directory, "state");
  await mkdir(workspace, { recursive: true });
  await mkdir(state, { recursive: true });
  const model = startModel(options.mode);
  let startedClient: ZCodeAgentClient | null = null;
  let startedLog: NotificationLog | null = null;
  try {
    const { configPath, credentialsPath } = await writeProviderConfig(directory, model.url);
    const cli = await Effect.runPromise(resolveZCodeCli());
    const client = new ZCodeAgentClient(cli, {
      requestTimeoutMs: 20_000,
      env: {
        HOME: directory,
        ZCODE_DATA_BASE_DIR: state,
        ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: configPath,
        ZCODE_CLI_CREDENTIALS_FILE: credentialsPath,
        TMPDIR: state,
      },
      providerStateDirectory: join(directory, "provider"),
      ...(options.launchProcess ? { launchProcess: options.launchProcess } : {}),
    });
    startedClient = client;
    client.on("diagnostic", (message) => process.stderr.write(`[${options.name}] ${message}\n`));
    const log = new NotificationLog(client);
    startedLog = log;
    const rpc = (method: string, params: unknown) =>
      Effect.runPromise(client.request(method, params, decodeRecordResponse, TIMEOUT_MS));
    client.start();
    const opened = await rpc("thread/start", {
      cwd: workspace,
      model: MODEL,
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      dynamicTools: [],
    });
    const openedThread = asRecord(asRecord(opened)?.thread);
    assert.ok(openedThread, "The thread response has a thread.");
    const threadId = openedThread.id;
    if (typeof threadId !== "string") throw new Error("The thread response has no id.");
    const started = log.waitFor("turn/started");
    await rpc("turn/start", {
      threadId,
      model: MODEL,
      input: [{ type: "text", text: "Do the work." }],
    });
    const turnId = turnIdOf(await started);
    assert.ok(turnId, "The turn has an id.");
    return { client, log, threadId, turnId, directory, model, cliVersion: cli.version };
  } catch (error) {
    process.stderr.write(
      `[${options.name}] openTurn failed: ${error instanceof Error ? error.message : String(error)}; cause: ${
        error instanceof Error && error.cause !== undefined ? String(error.cause) : "none"
      }\n`,
    );
    if (startedClient) await Effect.runPromise(startedClient.stop()).catch(() => undefined);
    startedLog?.close();
    model.stop();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

function turnIdOf(record: RecordedNotification): string | null {
  const turn = asRecord(record.params.turn);
  return stringField(turn, "id") ?? stringField(record.params, "turnId");
}

function textStates(
  records: readonly RecordedNotification[],
  throughIndex = records.length - 1,
): Map<string, TextState> {
  const states = new Map<string, TextState>();
  for (const record of records.slice(0, throughIndex + 1)) {
    const item = itemOf(record);
    const id = stringField(item, "id") ?? stringField(record.params, "itemId");
    if (!id) continue;
    if (record.method === "item/agentMessage/delta") {
      const current = states.get(id) ?? { id, text: "", status: "streaming" };
      current.text += stringField(record.params, "delta") ?? "";
      states.set(id, current);
      continue;
    }
    if (item?.type !== "agentMessage") continue;
    if (record.method === "item/started") {
      states.set(id, { id, text: stringField(item, "text") ?? "", status: "streaming" });
    } else if (record.method === "item/completed") {
      states.set(id, { id, text: stringField(item, "text") ?? "", status: "completed" });
    }
  }
  return states;
}

function agentMessages(states: Iterable<TextState>, turnId: string): AgentMessage[] {
  return [...states].map((state) => ({
    id: state.id,
    turnId,
    author: "agent",
    body: state.text,
    time: "22:00",
    createdAt: CREATED_AT,
    kind: "text",
    status: state.status,
    streaming: state.status === "streaming",
  }));
}

function desktopHold(turnId: string): { hold: (message: AgentMessage) => boolean; dispose: () => void } {
  return createRoot((dispose) => {
    const [activeTurnId] = createSignal<string | null>(turnId);
    return { hold: createTurnStreamHold(activeTurnId), dispose };
  });
}

function visibleDesktop(
  records: readonly RecordedNotification[],
  throughIndex: number,
  turnId: string,
  hold: (message: AgentMessage) => boolean,
): string[] {
  // Plain text rows pass through naturalThreadRows unchanged; its final filter is this hold.
  return agentMessages(textStates(records, throughIndex).values(), turnId)
    .filter((message) => !hold(message))
    .map((message) => message.id);
}

function indexOfRecord(
  log: NotificationLog,
  method: string,
  predicate: (record: RecordedNotification) => boolean = () => true,
): number {
  return log.records.findIndex((record) => record.method === method && predicate(record));
}

function toolStartIndices(records: readonly RecordedNotification[]): number[] {
  return records.flatMap((record, index) =>
    record.method === "item/started" && itemOf(record)?.type === "dynamicToolCall" ? [index] : [],
  );
}

function countCompleted(log: NotificationLog, itemId: string): number {
  return log.records.filter(
    (record) =>
      record.method === "item/completed" && itemIdOf(record) === itemId && itemOf(record)?.type === "agentMessage",
  ).length;
}

function completedText(log: NotificationLog, itemId: string): string | null {
  const record = log.records.find(
    (candidate) => candidate.method === "item/completed" && itemIdOf(candidate) === itemId,
  );
  return record ? stringField(itemOf(record), "text") : null;
}

function check(target: Check[], name: string, action: () => void): void {
  try {
    action();
    target.push({ name, passed: true });
  } catch (error) {
    target.push({ name, passed: false, detail: error instanceof Error ? error.message : String(error) });
  }
}

interface ProgressFixture {
  result: ScenarioResult;
  records: RecordedNotification[];
  turnId: string;
  cliVersion: string;
}

async function progressScenario(): Promise<ProgressFixture> {
  const name = "progress";
  const checks: Check[] = [];
  const turn = await openTurn({ name, mode: "progress" });
  let records: RecordedNotification[] = [];
  let dispose: () => void = () => undefined;
  try {
    await turn.log.waitFor("turn/completed");
    records = [...turn.log.records];
    const agentItems = [...textStates(records).values()];
    const first = agentItems[0];
    const second = agentItems[1];
    const final = agentItems[2];
    assert.ok(first && second && final, "Three text items are emitted.");
    const firstCompletion = indexOfRecord(turn.log, "item/completed", (record) => itemIdOf(record) === first.id);
    const secondCompletion = indexOfRecord(turn.log, "item/completed", (record) => itemIdOf(record) === second.id);
    const finalCompletion = indexOfRecord(turn.log, "item/completed", (record) => itemIdOf(record) === final.id);
    const turnCompletion = indexOfRecord(turn.log, "turn/completed");
    const firstDelta = indexOfRecord(turn.log, "item/agentMessage/delta", (record) => itemIdOf(record) === first.id);
    const toolStarts = records.flatMap((record, index) =>
      record.method === "item/started" && itemOf(record)?.type === "dynamicToolCall" ? [index] : [],
    );
    const firstTool = toolStarts[0] ?? -1;
    const secondTool = toolStarts[1] ?? -1;
    const holding = desktopHold(turn.turnId);
    const hold = holding.hold;
    dispose = holding.dispose;

    check(checks, "first progress is complete before its tool starts", () => {
      assert.ok(firstCompletion >= 0 && firstTool > firstCompletion, "First completion precedes the first tool.");
    });
    check(checks, "second progress is complete before its tool starts", () => {
      assert.ok(
        secondCompletion > firstTool && secondTool > secondCompletion,
        "Second completion precedes the second tool.",
      );
    });
    check(checks, "final answer is complete before the turn ends", () => {
      assert.ok(finalCompletion >= 0 && turnCompletion > finalCompletion, "Final completion precedes turn completion.");
    });
    check(checks, "each text item completes exactly once", () => {
      for (const item of agentItems) assert.equal(countCompleted(turn.log, item.id), 1, `${item.id} completes once.`);
    });
    check(checks, "full text is preserved without duplication", () => {
      assert.equal(first.text, "Working one. ");
      assert.equal(second.text, "Working two. ");
      assert.equal(final.text, "Final answer.");
      assert.equal(completedText(turn.log, first.id), first.text);
      assert.equal(completedText(turn.log, final.id), final.text);
    });
    check(checks, "reasoning completes with its text before the first tool", () => {
      const reasoning = records.find(
        (record) => record.method === "item/completed" && itemOf(record)?.type === "reasoning",
      );
      assert.ok(reasoning, "The reasoning item completes.");
      assert.equal(stringField(itemOf(reasoning), "text"), "Think one. ");
      assert.ok(records.indexOf(reasoning) < firstTool, "Reasoning completes before the first tool.");
    });
    check(checks, "desktop Natural hides streaming text, then reveals it at the native boundary", () => {
      assert.ok(firstDelta >= 0 && firstDelta < firstCompletion, "The first delta precedes completion.");
      assert.equal(textStates(records, firstDelta).get(first.id)?.text, "Working one. ");
      assert.equal(visibleDesktop(records, firstDelta, turn.turnId, hold).includes(first.id), false);
      assert.equal(visibleDesktop(records, firstCompletion, turn.turnId, hold).includes(first.id), true);
      assert.equal(visibleDesktop(records, firstTool, turn.turnId, hold).includes(first.id), true);
    });
    check(checks, "desktop Natural projects both progress rows before the turn ends", () => {
      assert.equal(visibleDesktop(records, secondTool, turn.turnId, hold).includes(second.id), true);
      assert.equal(visibleDesktop(records, turnCompletion - 1, turn.turnId, hold).includes(final.id), true);
    });
    check(checks, "Classic keeps streaming text visible before completion", () => {
      const classic = agentMessages(textStates(records, firstDelta).values(), turn.turnId);
      const row = classic.find((message) => message.id === first.id);
      assert.equal(row?.body, "Working one. ");
      assert.equal(row?.streaming, true);
    });
  } finally {
    dispose();
    await Effect.runPromise(turn.client.stop()).catch(() => undefined);
    turn.log.close();
    turn.model.stop();
    await rm(turn.directory, { recursive: true, force: true });
  }
  return {
    result: { name, passed: checks.every((entry) => entry.passed), checks, notifications: records.length },
    records,
    turnId: turn.turnId,
    cliVersion: turn.cliVersion,
  };
}

async function fallbackIdsScenario(): Promise<ScenarioResult> {
  const name = "fallback-ids";
  const checks: Check[] = [];
  const turn = await openTurn({ name, mode: "progress", launchProcess: stripAssistantMessageIds });
  try {
    await turn.log.waitFor("turn/completed");
    const items = [...textStates(turn.log.records).values()];
    const tools = toolStartIndices(turn.log.records);
    check(checks, "fallback text IDs are distinct for every model response", () => {
      assert.equal(items.length, 3);
      assert.equal(new Set(items.map((item) => item.id)).size, 3);
      assert.deepEqual(
        items.map((item) => item.text),
        ["Working one. ", "Working two. ", "Final answer."],
      );
      for (const item of items) assert.equal(countCompleted(turn.log, item.id), 1);
    });
    check(checks, "fallback progress completes before its next tool", () => {
      assert.ok(tools.length >= 2, "Two tools started.");
      const firstCompletion = indexOfRecord(turn.log, "item/completed", (record) => itemIdOf(record) === items[0]?.id);
      const secondCompletion = indexOfRecord(turn.log, "item/completed", (record) => itemIdOf(record) === items[1]?.id);
      assert.ok(firstCompletion < (tools[0] ?? -1), "First fallback item completes before the first tool.");
      assert.ok(secondCompletion < (tools[1] ?? -1), "Second fallback item completes before the second tool.");
    });
  } finally {
    await Effect.runPromise(turn.client.stop()).catch(() => undefined);
    turn.log.close();
    turn.model.stop();
    await rm(turn.directory, { recursive: true, force: true });
  }
  return { name, passed: checks.every((entry) => entry.passed), checks, notifications: turn.log.records.length };
}

async function fallbackCancelScenario(): Promise<ScenarioResult> {
  const name = "fallback-cancel";
  const checks: Check[] = [];
  const turn = await openTurn({
    name,
    mode: "cancel-after-progress",
    launchProcess: stripAssistantMessageIds,
  });
  try {
    const firstDelta = await turn.log.waitFor("item/agentMessage/delta");
    const firstId = itemIdOf(firstDelta);
    assert.ok(firstId, "The first fallback item has an id.");
    const secondDelta = await turn.log.waitFor("item/agentMessage/delta", (record) => itemIdOf(record) !== firstId);
    const secondId = itemIdOf(secondDelta);
    assert.ok(secondId, "The second fallback item has an id.");
    await Effect.runPromise(
      turn.client.request("turn/interrupt", { threadId: turn.threadId }, decodeRecordResponse, TIMEOUT_MS),
    );
    await turn.log.waitFor("turn/completed");
    const items = [...textStates(turn.log.records).values()];
    check(checks, "a later fallback item survives the first boundary and interruption", () => {
      assert.equal(items.length, 2);
      assert.notEqual(firstId, secondId);
      assert.equal(textStates(turn.log.records).get(secondId)?.text, "Partial progress. ");
      assert.equal(countCompleted(turn.log, secondId), 1);
    });
    check(checks, "the interrupted fallback turn is interrupted", () => {
      assert.equal(turnStatus(turn.log.records[indexOfRecord(turn.log, "turn/completed")]), "interrupted");
    });
  } finally {
    await Effect.runPromise(turn.client.stop()).catch(() => undefined);
    turn.log.close();
    turn.model.stop();
    await rm(turn.directory, { recursive: true, force: true });
  }
  return { name, passed: checks.every((entry) => entry.passed), checks, notifications: turn.log.records.length };
}

async function duplicateWithoutSeqScenario(): Promise<ScenarioResult> {
  const name = "dup-seq";
  const checks: Check[] = [];
  const turn = await openTurn({ name, mode: "progress", launchProcess: duplicateModelCompleteWithoutSeq });
  try {
    await turn.log.waitFor("turn/completed");
    const items = [...textStates(turn.log.records).values()];
    const first = items[0];
    assert.ok(first, "The first text item is present.");
    check(checks, "a seq-less duplicated completion is ignored by request identity", () => {
      assert.equal(countCompleted(turn.log, first.id), 1);
      assert.equal(completedText(turn.log, first.id), "Working one. ");
      assert.equal(items.length, 3);
    });
  } finally {
    await Effect.runPromise(turn.client.stop()).catch(() => undefined);
    turn.log.close();
    turn.model.stop();
    await rm(turn.directory, { recursive: true, force: true });
  }
  return { name, passed: checks.every((entry) => entry.passed), checks, notifications: turn.log.records.length };
}

async function duplicateWithoutIdentityScenario(): Promise<ScenarioResult> {
  const name = "dup-noid";
  const checks: Check[] = [];
  const turn = await openTurn({ name, mode: "progress", launchProcess: duplicateModelCompleteWithoutIdentity });
  try {
    await turn.log.waitFor("turn/completed");
    const items = [...textStates(turn.log.records).values()];
    const first = items[0];
    assert.ok(first, "The first text item is present.");
    check(checks, "a completion without seq, event id or request id is ignored at the response boundary", () => {
      assert.equal(countCompleted(turn.log, first.id), 1);
      assert.equal(completedText(turn.log, first.id), "Working one. ");
      assert.equal(items.length, 3);
    });
  } finally {
    await Effect.runPromise(turn.client.stop()).catch(() => undefined);
    turn.log.close();
    turn.model.stop();
    await rm(turn.directory, { recursive: true, force: true });
  }
  return { name, passed: checks.every((entry) => entry.passed), checks, notifications: turn.log.records.length };
}

async function replayAfterToolScenario(): Promise<ScenarioResult> {
  const name = "replay-tool";
  const checks: Check[] = [];
  const turn = await openTurn({ name, mode: "progress", launchProcess: replayModelCompleteAfterTool });
  try {
    await turn.log.waitFor("turn/completed");
    const items = [...textStates(turn.log.records).values()];
    const first = items[0];
    assert.ok(first, "The first text item is present.");
    check(checks, "a replayed completion after a tool event is ignored", () => {
      assert.equal(countCompleted(turn.log, first.id), 1);
      assert.equal(items.length, 3);
      assert.deepEqual(
        items.map((item) => item.text),
        ["Working one. ", "Working two. ", "Final answer."],
      );
    });
  } finally {
    await Effect.runPromise(turn.client.stop()).catch(() => undefined);
    turn.log.close();
    turn.model.stop();
    await rm(turn.directory, { recursive: true, force: true });
  }
  return { name, passed: checks.every((entry) => entry.passed), checks, notifications: turn.log.records.length };
}

async function lateRequestCompletedScenario(): Promise<ScenarioResult> {
  const name = "late-cmp";
  const checks: Check[] = [];
  const turn = await openTurn({ name, mode: "progress", launchProcess: lateRequestCompletedWithoutStarted });
  try {
    await turn.log.waitFor("turn/completed");
    const items = [...textStates(turn.log.records).values()];
    const tools = toolStartIndices(turn.log.records);
    const second = items[1];
    assert.ok(second, "The second text item is present.");
    const secondCompletion = indexOfRecord(turn.log, "item/completed", (record) => itemIdOf(record) === second.id);
    check(checks, "a late old request completion does not suppress the next response", () => {
      assert.equal(items.length, 3);
      assert.equal(countCompleted(turn.log, second.id), 1);
      assert.ok(secondCompletion >= 0 && secondCompletion < (tools[1] ?? -1), "Second item completes before its tool.");
      assert.equal(textStates(turn.log.records).get(second.id)?.text, "Working two. ");
    });
  } finally {
    await Effect.runPromise(turn.client.stop()).catch(() => undefined);
    turn.log.close();
    turn.model.stop();
    await rm(turn.directory, { recursive: true, force: true });
  }
  return { name, passed: checks.every((entry) => entry.passed), checks, notifications: turn.log.records.length };
}

async function protocolOrderScenario(): Promise<ScenarioResult> {
  const name = "protocol-order";
  const checks: Check[] = [];
  const recorder = protocolRecorder();
  const turn = await openTurn({ name, mode: "progress", launchProcess: recorder.launch });
  try {
    await turn.log.waitFor("turn/completed");
    const events = recorder.records.filter((record) => record.type !== null);
    const started = recorder.records.filter((record) => record.coreType === "model_request_started");
    const completed = recorder.records.filter((record) => record.coreType === "model_request_completed");
    const ordered = recorder.records.filter(
      (record) =>
        record.coreType === "model_request_started" ||
        record.coreType === "model_request_completed" ||
        record.modelComplete,
    );
    let activeRequest: string | null = null;
    let completedRequest: string | null = null;
    let modelCompleteCount = 0;
    let orderingValid = true;
    for (const record of ordered) {
      if (record.coreType === "model_request_started") {
        activeRequest = record.requestId;
        completedRequest = null;
      } else if (record.coreType === "model_request_completed") {
        if (record.requestId === activeRequest) completedRequest = record.requestId;
      } else if (record.modelComplete) {
        if (!completedRequest || completedRequest !== activeRequest) orderingValid = false;
        modelCompleteCount += 1;
      }
    }
    check(checks, "the real app server gives every session event seq and eventId", () => {
      assert.ok(events.length > 0);
      assert.ok(events.every((record) => record.seq && record.eventId));
    });
    check(checks, "each ModelComplete follows its request start and completion", () => {
      assert.equal(started.length, 3);
      assert.equal(completed.length, 3);
      assert.equal(modelCompleteCount, 3);
      assert.equal(
        started.every((record) => record.requestId !== null),
        true,
      );
      assert.equal(new Set(started.map((record) => record.requestId)).size, 3);
      assert.equal(orderingValid, true);
    });
  } finally {
    await Effect.runPromise(turn.client.stop()).catch(() => undefined);
    turn.log.close();
    turn.model.stop();
    await rm(turn.directory, { recursive: true, force: true });
  }
  return { name, passed: checks.every((entry) => entry.passed), checks, notifications: turn.log.records.length };
}

async function duplicateScenario(): Promise<ScenarioResult> {
  const name = "duplicate";
  const checks: Check[] = [];
  const turn = await openTurn({ name, mode: "progress", launchProcess: duplicateModelComplete });
  try {
    await turn.log.waitFor("turn/completed");
    const first = [...textStates(turn.log.records).values()][0];
    assert.ok(first, "The first text item is present.");
    check(checks, "a duplicated ModelComplete event does not duplicate the item", () => {
      assert.equal(countCompleted(turn.log, first.id), 1);
      assert.equal(completedText(turn.log, first.id), "Working one. ");
    });
    check(checks, "a duplicated event does not add a fallback card", () => {
      assert.equal([...textStates(turn.log.records).values()].length, 3);
    });
  } finally {
    await Effect.runPromise(turn.client.stop()).catch(() => undefined);
    turn.log.close();
    turn.model.stop();
    await rm(turn.directory, { recursive: true, force: true });
  }
  return { name, passed: checks.every((entry) => entry.passed), checks, notifications: turn.log.records.length };
}

async function cancelScenario(): Promise<ScenarioResult> {
  const name = "cancel";
  const checks: Check[] = [];
  const turn = await openTurn({ name, mode: "cancel" });
  try {
    const delta = await turn.log.waitFor("item/agentMessage/delta");
    const itemId = itemIdOf(delta);
    assert.ok(itemId, "The open text item has an id.");
    await Effect.runPromise(
      turn.client.request("turn/interrupt", { threadId: turn.threadId }, decodeRecordResponse, TIMEOUT_MS),
    );
    await turn.log.waitFor("turn/completed");
    const completion = indexOfRecord(turn.log, "item/completed", (record) => itemIdOf(record) === itemId);
    const turnCompletion = indexOfRecord(turn.log, "turn/completed");
    check(checks, "cancel completes the open text item exactly once", () => {
      assert.equal(countCompleted(turn.log, itemId), 1);
      assert.ok(completion >= 0 && completion < turnCompletion, "The item completes before the turn.");
      assert.equal(textStates(turn.log.records).get(itemId)?.text, "Partial progress. ");
    });
    check(checks, "cancel reports an interrupted turn", () => {
      assert.equal(turnStatus(turn.log.records[turnCompletion]), "interrupted");
    });
  } finally {
    await Effect.runPromise(turn.client.stop()).catch(() => undefined);
    turn.log.close();
    turn.model.stop();
    await rm(turn.directory, { recursive: true, force: true });
  }
  return { name, passed: checks.every((entry) => entry.passed), checks, notifications: turn.log.records.length };
}

async function failureScenario(): Promise<ScenarioResult> {
  const name = "failure";
  const checks: Check[] = [];
  const turn = await openTurn({ name, mode: "progress", launchProcess: crashOnSecondTextDelta });
  try {
    await turn.log.waitFor("turn/completed");
    const items = [...textStates(turn.log.records).values()];
    const open = items.at(-1);
    assert.ok(open, "A text item was open when the process failed.");
    const completion = indexOfRecord(turn.log, "item/completed", (record) => itemIdOf(record) === open.id);
    const turnCompletion = indexOfRecord(turn.log, "turn/completed");
    check(checks, "failure completes the open text item exactly once", () => {
      assert.equal(items.length, 2);
      assert.equal(countCompleted(turn.log, open.id), 1);
      assert.ok(completion >= 0 && completion < turnCompletion, "The item completes before the failed turn.");
    });
    check(checks, "failure reports a failed turn", () => {
      assert.equal(turnStatus(turn.log.records[turnCompletion]), "failed");
    });
  } finally {
    await Effect.runPromise(turn.client.stop()).catch(() => undefined);
    turn.log.close();
    turn.model.stop();
    await rm(turn.directory, { recursive: true, force: true });
  }
  return { name, passed: checks.every((entry) => entry.passed), checks, notifications: turn.log.records.length };
}

function mobilePage(
  agentId: string,
  threadId: string,
  messageTurnId: string,
  activeTurnId: string | null,
  revision: number,
  states: readonly TextState[],
): ConversationPage {
  return {
    agentId,
    threadId,
    activeTurnId,
    revision,
    messages: states.map(
      (state): ConversationMessage => ({
        id: state.id,
        turnId: messageTurnId,
        author: "assistant",
        source: "assistant",
        text: state.text,
        createdAt: CREATED_AT,
        status: state.status,
      }),
    ),
    references: {},
    pageInfo: { hasOlder: false, olderCursor: null },
  };
}

function mobileChecks(records: readonly RecordedNotification[], turnId: string): Check[] {
  const checks: Check[] = [];
  const states = textStates(records);
  const first = [...states.values()][0];
  assert.ok(first, "The mobile scenario has a progress item.");
  const agentId = "agent-mobile";
  const threadId = "thread-mobile";
  const store = new MobileConversationStore((flush) => {
    flush();
    return () => undefined;
  });
  store.subscribe(agentId, () => undefined);
  store.applyPage(mobilePage(agentId, threadId, turnId, turnId, 1, []));
  store.enqueue({
    type: "conversation-delta",
    agentId,
    threadId,
    turnId,
    messageId: first.id,
    delta: "Working one. ",
    createdAt: CREATED_AT,
    revision: 2,
  });
  store.flush();
  check(checks, "mobile starts the first progress row as streaming", () => {
    const message = store.get(agentId)?.messages[0];
    assert.equal(message?.status, "streaming");
    assert.equal(message?.text, "Working one. ");
  });
  store.applyPage(mobilePage(agentId, threadId, turnId, turnId, 3, [{ ...first, status: "completed" }]));
  check(checks, "mobile marks progress complete before the turn ends", () => {
    const current = store.get(agentId);
    assert.equal(current?.activeTurnId, turnId);
    assert.equal(current?.messages[0]?.status, "completed");
    assert.equal(current?.messages[0]?.text, "Working one. ");
  });
  const all = [...states.values()].map((state) => ({ ...state, status: "completed" as const }));
  store.applyPage(mobilePage(agentId, threadId, turnId, turnId, 4, all));
  store.applyPage(mobilePage(agentId, threadId, turnId, turnId, 4, all));
  store.applyPage(mobilePage(agentId, threadId, turnId, null, 5, all));
  check(checks, "mobile keeps one row per progress item after completion and replay", () => {
    const messages = store.get(agentId)?.messages ?? [];
    assert.equal(messages.length, all.length);
    assert.deepEqual(
      messages.map((message) => message.id),
      all.map((item) => item.id),
    );
    assert.ok(messages.every((message) => message.status === "completed"));
  });
  return checks;
}

try {
  const progress = await progressScenario();
  report.scenarios.push(progress.result);
  report.appServer = `zcode app-server ${progress.cliVersion}`;
  report.scenarios.push(await fallbackIdsScenario());
  report.scenarios.push(await fallbackCancelScenario());
  report.scenarios.push(await duplicateScenario());
  report.scenarios.push(await duplicateWithoutSeqScenario());
  report.scenarios.push(await duplicateWithoutIdentityScenario());
  report.scenarios.push(await replayAfterToolScenario());
  report.scenarios.push(await lateRequestCompletedScenario());
  report.scenarios.push(await protocolOrderScenario());
  report.scenarios.push(await cancelScenario());
  report.scenarios.push(await failureScenario());
  const mobile = mobileChecks(progress.records, progress.turnId);
  report.scenarios.push({
    name: "mobile-projection",
    passed: mobile.every((entry) => entry.passed),
    checks: mobile,
  });
  report.passed = report.scenarios.every((scenario) => scenario.passed);
} catch (error) {
  report.failure = error instanceof Error ? (error.stack ?? error.message) : String(error);
  report.passed = false;
} finally {
  await rm(root, { recursive: true, force: true });
  await writeFile(join(OUT, "report.json"), JSON.stringify(report, null, 2));
}

if (!report.passed) {
  process.stderr.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(
    `${JSON.stringify({ passed: true, scenarios: report.scenarios.length, report: join(OUT, "report.json") })}\n`,
  );
}
