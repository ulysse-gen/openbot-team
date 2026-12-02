import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { attachmentMimeTypeForName } from "@openbot/contracts/attachment-files";
import type { AgentModelInput, AgentReasoningEffort } from "@openbot/contracts/ipc";
import { type DynamicRecord, isString } from "@openbot/contracts/runtime-values";
import { redactText } from "@openbot/logging";
import { Deferred, Effect } from "effect";
import { TurnContext } from "./agent/turn-context";
import { type AgentClient, type AgentProvider, type DiagnosticOrigin, RequestTimeoutError } from "./agent-client";
import { type AgentCliInfo, cliPathEnvironment, cliSpawnTarget } from "./cli";
import { JsonLineDecoder } from "./jsonl";
import { type DynamicToolNamespace, LocalMcpBridge, type LocalMcpSession } from "./local-mcp-bridge";
import {
  agentMcpServers,
  claudeMcpServers,
  computerUseParam,
  type McpDropReporter,
  type McpEndpointSource,
  type McpServerSource,
  type McpToolRuntimeSource,
  mcpAgentParam,
  usableMcpServers,
} from "./mcp-provider-shapes";
import { mcpSecretValues } from "./mcp-redaction";
import { PendingServerRequests } from "./pending-server-requests";
import type { SpawnTarget } from "./process-confinement";
import type { ProcessLaunch, StreamedProcess } from "./process-launch";
import {
  type AppServerNotification,
  type AppServerRequest,
  type DynamicToolResult,
  getArray,
  getString,
  isRecord,
  type RequestId,
  type ResponseDecoder,
  type RpcError,
  type ThreadItem,
} from "./protocol";
import {
  type ProviderClientOperationError,
  providerCall,
  providerFailure,
  providerSync,
  requiredString,
} from "./provider-client-effects";
import { endProcessGroupOnExit, PROVIDER_PROCESS_GROUP } from "./provider-process-group";
import { registerProviderProcess } from "./provider-processes";
import { createDiagnosticStream } from "./stderr-diagnostics";
import { endProcessTree } from "./windows-process-tree";
import { readZCodeUsage, zcodeSignedIn } from "./zcode-usage";

const ZCODE_START_TIMEOUT_MS = 120_000;
const ZCODE_REQUEST_TIMEOUT_MS = 60_000;
const ZCODE_TURN_START_TIMEOUT_MS = 60_000;

interface ZCodeModel {
  id: string;
  name: string;
  contextWindow: number;
  maxOutputTokens: number;
  inputs?: readonly AgentModelInput[];
  levels: readonly AgentReasoningEffort[];
  defaultLevel: AgentReasoningEffort;
  thoughtLevels: Readonly<Record<string, string>>;
}

const ZCODE_MODELS: readonly ZCodeModel[] = [
  {
    id: "GLM-5.4",
    name: "GLM-5.4",
    contextWindow: 500_000,
    maxOutputTokens: 128_000,
    inputs: ["image"],
    levels: ["low", "high", "max"],
    defaultLevel: "max",
    thoughtLevels: { low: "low", high: "high", max: "max" },
  },
  {
    id: "GLM-5.3",
    name: "GLM-5.3",
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    levels: ["low", "high", "max"],
    defaultLevel: "max",
    thoughtLevels: { low: "low", high: "high", max: "max" },
  },
  {
    id: "GLM-5.3-Flash",
    name: "GLM-5.3-Flash",
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    inputs: ["image"],
    levels: ["low", "high", "max"],
    defaultLevel: "max",
    thoughtLevels: { low: "low", high: "high", max: "max" },
  },
  {
    id: "GLM-5.3-FlashX",
    name: "GLM-5.3-FlashX",
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    inputs: ["image"],
    levels: ["low", "high", "max"],
    defaultLevel: "max",
    thoughtLevels: { low: "low", high: "high", max: "max" },
  },
  {
    id: "GLM-5.2",
    name: "GLM-5.2",
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    levels: ["none", "high", "max"],
    defaultLevel: "max",
    thoughtLevels: { none: "disabled", high: "high", max: "max" },
  },
  {
    id: "GLM-5-Turbo",
    name: "GLM-5-Turbo",
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    levels: ["none", "high"],
    defaultLevel: "high",
    thoughtLevels: { none: "disabled", high: "enabled" },
  },
  {
    id: "GLM-5.1",
    name: "GLM-5.1",
    contextWindow: 200_000,
    maxOutputTokens: 128_000,
    levels: ["none", "high"],
    defaultLevel: "high",
    thoughtLevels: { none: "disabled", high: "enabled" },
  },
  {
    id: "GLM-5",
    name: "GLM-5",
    contextWindow: 200_000,
    maxOutputTokens: 128_000,
    levels: ["none", "high"],
    defaultLevel: "high",
    thoughtLevels: { none: "disabled", high: "enabled" },
  },
  {
    id: "GLM-4.7",
    name: "GLM-4.7",
    contextWindow: 200_000,
    maxOutputTokens: 128_000,
    levels: ["none", "high"],
    defaultLevel: "high",
    thoughtLevels: { none: "disabled", high: "enabled" },
  },
  {
    id: "GLM-4.6",
    name: "GLM-4.6",
    contextWindow: 200_000,
    maxOutputTokens: 128_000,
    levels: ["none", "high"],
    defaultLevel: "high",
    thoughtLevels: { none: "disabled", high: "enabled" },
  },
];

interface ClientEvents {
  notification: [notification: AppServerNotification];
  request: [request: AppServerRequest];
  exit: [error: Error];
  diagnostic: [message: string, origin?: DiagnosticOrigin];
}

interface ZCodeTurn {
  id: string;
  startedAt: number;
  items: Map<string, ThreadItem>;
  stopped: boolean;
  textProduced: boolean;
  started: Deferred.Deferred<string>;
}

interface ZCodeThread {
  id: string;
  cwd: string;
  model: string | null;
  developerInstructions: string;
  instructionsSent: boolean;
  mcp: LocalMcpSession;
  turn: ZCodeTurn | null;
  compacting: boolean;
  closed: boolean;
}

type ZCodeNotificationParams = object;

interface ZCodeImageAttachment {
  kind: "image";
  localPath: string;
  filename: string;
  mimeType: string;
}

interface PendingCall {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export interface ZCodeProviderOptions {
  requestTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  extraEnv?: () => Record<string, string>;
  confine?(target: SpawnTarget): SpawnTarget;
  mcpServers?: McpServerSource;
  reportMcpDrops?: McpDropReporter;
  mcpToolRuntimes?: McpToolRuntimeSource;
  mcpEndpoint?: McpEndpointSource;
  providerStateDirectory?: string;
  profileGeneration?: boolean;
  launchProcess?: ProcessLaunch;
}

export class ZCodeAgentClient extends EventEmitter<ClientEvents> implements AgentClient {
  readonly provider: AgentProvider = "zcode";
  readonly contextCompaction = "request";
  readonly turnContext = true;
  readonly imageInput = (externalThreadId: string): boolean =>
    this.#model(this.#threads.get(externalThreadId)?.model ?? null)?.inputs?.includes("image") === true;
  readonly #cli: AgentCliInfo;
  readonly #options: ZCodeProviderOptions;
  readonly #turnContext = new TurnContext();
  readonly #bridge = new LocalMcpBridge();
  readonly #requests = new PendingServerRequests((request) => this.emit("request", request));
  readonly #threads = new Map<string, ZCodeThread>();
  readonly #pending = new Map<RequestId, PendingCall>();
  readonly #modelProviders = new Map<string, string>();
  readonly #approvals = new Map<string, Promise<unknown>>();
  readonly #compactWaiters = new Map<string, Deferred.Deferred<boolean>>();
  #catalog: { models: ZCodeModel[]; providers: Map<string, string>; at: number } | null = null;
  readonly #models = new Map<string, ZCodeModel>();
  readonly #secrets = new Set<string>();
  #decoder = new JsonLineDecoder();
  #process: StreamedProcess | null = null;
  #nextId = 1;
  #running = false;
  #stopping = false;

  constructor(cli: AgentCliInfo, options: ZCodeProviderOptions = {}) {
    super();
    this.#cli = cli;
    this.#options = options;
  }

  get running(): boolean {
    return this.#running;
  }

  contextWindow(externalThreadId: string): number | null {
    return this.#model(this.#threads.get(externalThreadId)?.model ?? null)?.contextWindow ?? null;
  }

  #model(id: string | null): ZCodeModel | undefined {
    return id ? (this.#models.get(id) ?? zcodeModel(id)) : undefined;
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#stopping = false;
    this.#spawn();
  }

  readonly stop = Effect.fn("ZCodeAgentClient.stop")(function* (this: ZCodeAgentClient) {
    this.#running = false;
    this.#stopping = true;
    this.#requests.rejectAll("ZCode stopped.");
    for (const waiter of this.#compactWaiters.values()) Effect.runFork(Deferred.succeed(waiter, false));
    this.#compactWaiters.clear();
    for (const thread of this.#threads.values()) thread.closed = true;
    this.#threads.clear();
    this.#rejectPending(new Error("ZCode stopped."));
    const child = this.#process;
    this.#process = null;
    if (child) yield* providerCall(() => this.#kill(child));
    yield* this.#bridge.close().pipe(Effect.ignore);
  });

  readonly releaseThread = Effect.fn("ZCodeAgentClient.releaseThread")(function* (this: ZCodeAgentClient, id: string) {
    const thread = this.#threads.get(id);
    if (!thread) {
      this.#turnContext.forget(id);
      return;
    }
    if (thread.turn || thread.compacting) return yield* providerFailure(new Error("The ZCode session is busy."));
    thread.closed = true;
    this.#threads.delete(id);
    this.#turnContext.forget(id);
    thread.mcp.close();
    yield* providerCall(() => this.#call("session/close", { sessionId: id }, 10_000)).pipe(Effect.ignore);
  });

  readonly request = Effect.fn("ZCodeAgentClient.request")(function* <T>(
    this: ZCodeAgentClient,
    method: string,
    params: unknown,
    decoder: ResponseDecoder<T>,
    timeoutMs?: number,
  ): Effect.fn.Return<T, ProviderClientOperationError> {
    if (!this.#running) return yield* providerFailure(new Error("ZCode is not running."));
    let response: unknown;
    switch (method) {
      case "initialize":
        response = {};
        break;
      case "account/read":
        response = {
          account: zcodeSignedIn({ ...process.env, ...this.#options.env }) ? { type: "zcode", email: null } : null,
          requiresOpenaiAuth: false,
        };
        break;
      case "account/rateLimits/read": {
        const usage = yield* readZCodeUsage(this.#options.env).pipe(Effect.catch(() => Effect.succeed({ limits: [] })));
        const limit = usage.limits[0];
        response = {
          rateLimits: limit
            ? {
                limitId: "zcode",
                limitName: "ZCode",
                primary: limit.primary,
                secondary: limit.secondary,
              }
            : null,
        };
        break;
      }
      case "plugin/list":
        response = { marketplaces: [] };
        break;
      case "model/list": {
        const catalog = yield* this.#listCatalog();
        for (const [modelId, providerId] of catalog.providers) this.#modelProviders.set(modelId, providerId);
        response = {
          data: catalog.models.map((model) => ({
            model: model.id,
            displayName: model.name,
            defaultReasoningEffort: model.defaultLevel,
            supportedReasoningEfforts: model.levels.map((reasoningEffort) => ({ reasoningEffort })),
            reasoningEffortConfigurable: true,
            ...(model.inputs ? { inputs: [...model.inputs] } : {}),
          })),
        };
        break;
      }
      case "thread/start":
      case "thread/resume": {
        const thread = yield* this.#openThread(params, method === "thread/resume", timeoutMs);
        this.#turnContext.set(thread.id, params, method === "thread/resume");
        response = { thread: { id: thread.id } };
        break;
      }
      case "thread/read": {
        const id = yield* providerSync(() => requiredString(params, "threadId"));
        response = { thread: { id, turns: [] } };
        break;
      }
      case "turn/start":
      case "turn/steer": {
        const id = yield* providerSync(() => requiredString(params, "threadId"));
        const thread = this.#threads.get(id);
        if (!thread) return yield* providerFailure(new Error("The ZCode session is not open."));
        response = yield* this.#prompt(thread, params, method === "turn/steer");
        break;
      }
      case "turn/interrupt": {
        const id = yield* providerSync(() => requiredString(params, "threadId"));
        const thread = this.#threads.get(id);
        if (thread?.turn) {
          thread.turn.stopped = true;
          yield* providerCall(() => this.#call("session/stop", { sessionId: id }, 15_000)).pipe(Effect.ignore);
        }
        response = {};
        break;
      }
      case "thread/compact/start": {
        const id = yield* providerSync(() => requiredString(params, "threadId"));
        const thread = this.#threads.get(id);
        if (!thread) return yield* providerFailure(new Error("The ZCode session is not open."));
        if (thread.compacting) {
          response = {};
          break;
        }
        const waiter = Deferred.makeUnsafe<boolean>();
        this.#compactWaiters.set(id, waiter);
        thread.compacting = true;
        const result = yield* providerCall(() => this.#call("session/compact", { sessionId: id }, 120_000)).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              if (thread.compacting) {
                thread.compacting = false;
                this.#compactWaiters.delete(id);
              }
            }),
          ),
        );
        const state = getString(getObject(result, "compact"), "state");
        if (state === "already_running") {
          thread.compacting = false;
          this.#compactWaiters.delete(id);
          response = {};
          break;
        }
        const completed = yield* Effect.tryPromise({
          try: () =>
            Promise.race([
              Effect.runPromise(Deferred.await(waiter)),
              new Promise<boolean>((_, reject) =>
                setTimeout(() => reject(new RequestTimeoutError("ZCode", "session/compact")), 120_000),
              ),
            ]),
          catch: providerFailure,
        });
        thread.compacting = false;
        this.#compactWaiters.delete(id);
        if (!completed) return yield* providerFailure(new Error("ZCode compaction failed."));
        response = {};
        break;
      }
      case "thread/name/set":
        response = {};
        break;
      default:
        return yield* providerFailure(new Error(`ZCode does not implement ${method}.`));
    }
    return yield* providerSync(() => decoder(response));
  });

  readonly #openThread = Effect.fn("ZCodeAgentClient.openThread")(function* (
    this: ZCodeAgentClient,
    params: unknown,
    resume: boolean,
    timeoutMs?: number,
  ) {
    const cwd = yield* providerSync(() => requiredString(params, "cwd"));
    const model = getString(params, "model");
    const requestedId = resume ? getString(params, "threadId") : null;
    let mcpThreadId = requestedId ?? "";
    if (!this.#process) this.#spawn();
    const mcp = yield* this.#bridge
      .createSession(
        requestedId ?? randomUUID(),
        getArray(params, "dynamicTools").filter(isNamespace),
        () => this.#threads.get(mcpThreadId)?.turn?.id ?? null,
        (call, signal, detachAfterMs) => this.#callTool(call, signal, detachAfterMs),
      )
      .pipe(Effect.mapError(providerFailure));
    const handoff = claudeMcpServers(
      yield* usableMcpServers(
        agentMcpServers(this.#options.mcpServers?.(mcpAgentParam(params)) ?? [], computerUseParam(params)),
        this.#options.mcpToolRuntimes?.(),
        this.#options.mcpEndpoint,
        mcpAgentParam(params),
      ).pipe(Effect.mapError(providerFailure)),
    );
    this.#options.reportMcpDrops?.(this.provider, handoff.dropped);
    const mcpServers = [
      ...mcp.servers.map((server) => ({
        name: server.name,
        type: "http" as const,
        url: server.url,
        headers: server.headers,
      })),
      ...Object.entries(handoff.servers).map(([name, server]) =>
        server.type === "stdio"
          ? {
              name,
              command: server.command,
              args: [...server.args],
              env: Object.entries(server.env).map(([key, value]) => ({ name: key, value })),
              ...(server.cwd ? { cwd: server.cwd } : {}),
            }
          : {
              name,
              type: "http" as const,
              url: server.url,
              headers: Object.entries(server.headers).map(([key, value]) => ({ name: key, value })),
            },
      ),
    ];
    const mode = zcodePermissionMode(getString(params, "approvalPolicy"), getString(params, "sandbox"));
    const startEntry = this.#model(model);
    const startEffort = startEntry
      ? zcodeThoughtLevel(startEntry, getString(params, "effort") ?? startEntry.defaultLevel)
      : null;
    const startSelection =
      model && this.#modelProviders.has(model) && startEffort
        ? {
            providerId: this.#modelProviders.get(model),
            modelId: model,
            options: { reasoningLevel: startEffort },
          }
        : null;
    let response: unknown;
    response = yield* providerCall(() =>
      resume
        ? this.#call(
            "session/resume",
            {
              sessionId: requestedId,
              workspace: workspaceRef(cwd),
              mcpServers,
            },
            timeoutMs ?? ZCODE_START_TIMEOUT_MS,
          )
        : this.#call(
            "session/create",
            {
              workspace: workspaceRef(cwd),
              titleGenerationEnabled: false,
              mcpServers,
              mode,
              ...(startSelection ? { model: startSelection } : {}),
            },
            timeoutMs ?? ZCODE_START_TIMEOUT_MS,
          ),
    );
    const sessionId = resume ? requestedId : getString(getObject(response, "session"), "sessionId");
    if (!sessionId) throw new Error("ZCode did not return a session id.");
    if (resume)
      yield* providerCall(() => this.#call("session/setMode", { sessionId, mode }, 30_000)).pipe(Effect.ignore);
    mcpThreadId = sessionId;
    mcp.setThreadId(sessionId);
    const settings = getObject(response, "settings");
    for (const item of getArray(getObject(settings, "model"), "available")) {
      const ref = getObject(item, "ref");
      const modelId = getString(ref, "modelId");
      const providerId = getString(ref, "providerId");
      if (modelId && providerId && !this.#modelProviders.has(modelId)) this.#modelProviders.set(modelId, providerId);
    }
    if (startSelection && !resume) {
      const current = getObject(getObject(response, "session"), "model");
      if (getString(current, "modelId") !== model)
        yield* providerCall(() =>
          this.#call("session/setModel", {
            sessionId,
            model: startSelection,
            persistAsWorkspaceLastUsed: false,
          }),
        );
    }
    yield* providerCall(() =>
      this.#call("session/subscribe", {
        sessionId,
        deliveryKind: "desktop-continuous",
        includeSnapshot: false,
      }),
    );
    const thread: ZCodeThread = {
      id: sessionId,
      cwd,
      model,
      developerInstructions: getString(params, "developerInstructions") ?? "",
      instructionsSent: false,
      mcp,
      turn: null,
      compacting: false,
      closed: false,
    };
    this.#threads.set(sessionId, thread);
    return thread;
  });

  readonly #callTool = Effect.fn("ZCodeAgentClient.callTool")(function* (
    this: ZCodeAgentClient,
    params: { threadId: string; turnId: string; callId: string; namespace: string; tool: string; arguments: unknown },
    signal: AbortSignal,
    detachAfterMs: number | undefined,
  ): Effect.fn.Return<DynamicToolResult, ProviderClientOperationError> {
    const result = yield* this.#requests.call("item/tool/call", params, signal, detachAfterMs);
    if (!isToolResult(result)) return yield* providerFailure(new Error("ZCode returned an invalid tool result."));
    return result;
  });

  readonly #listCatalog = Effect.fn("ZCodeAgentClient.listCatalog")(function* (this: ZCodeAgentClient) {
    const now = Date.now();
    if (this.#catalog && now - this.#catalog.at < 5 * 60_000) return this.#catalog;
    const cwd = join(this.#options.providerStateDirectory ?? process.cwd(), "catalog");
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    const probe = yield* providerCall(() =>
      this.#call(
        "session/create",
        {
          workspace: workspaceRef(cwd),
          titleGenerationEnabled: false,
          persistence: "deferred",
        },
        30_000,
      ),
    ).pipe(Effect.option);
    if (probe._tag === "None") return { models: [...ZCODE_MODELS], providers: new Map() };
    const created = probe.value;
    const sessionId = getString(getObject(created, "session"), "sessionId");
    const settings = getObject(created, "settings");
    const catalog = zcodeCatalog(getObject(settings, "model"));
    if (sessionId) yield* providerCall(() => this.#call("session/close", { sessionId }, 10_000)).pipe(Effect.ignore);
    if (catalog.models.length === 0) return { models: [...ZCODE_MODELS], providers: new Map() };
    this.#catalog = { ...catalog, at: now };
    for (const model of catalog.models) this.#models.set(model.id, model);
    return catalog;
  });

  readonly #prompt = Effect.fn("ZCodeAgentClient.prompt")(function* (
    this: ZCodeAgentClient,
    thread: ZCodeThread,
    params: unknown,
    steer: boolean,
  ) {
    if (thread.turn && !steer) return yield* providerFailure(new Error("The ZCode session is busy."));
    const requestedModel = getString(params, "model");
    const model = requestedModel ?? thread.model;
    const providerId = model ? this.#modelProviders.get(model) : undefined;
    const entry = this.#model(model);
    const effort = entry ? zcodeThoughtLevel(entry, getString(params, "effort") ?? entry.defaultLevel) : null;
    const modelSelection =
      model && providerId && effort ? { providerId, modelId: model, options: { reasoningLevel: effort } } : undefined;
    if (model && model !== thread.model) thread.model = model;
    if (!modelSelection && effort)
      yield* providerCall(() =>
        this.#call("session/setThoughtLevel", {
          sessionId: thread.id,
          thoughtLevel: effort,
          persistAsWorkspaceLastUsed: false,
        }),
      );
    const { text, images } = promptParts(params);
    if (images.length > 0 && !this.#model(thread.model)?.inputs?.includes("image"))
      return yield* providerFailure(new Error("This ZCode model does not accept images."));
    if (!text.trim()) return yield* providerFailure(new Error("The ZCode prompt is empty."));
    this.#turnContext.noteStop(thread.id, params);
    const context = this.#turnContext.take(thread.id, text.startsWith("/"));
    const instructions = thread.instructionsSent ? [] : [thread.developerInstructions].filter(Boolean);
    thread.instructionsSent = true;
    const content = [...instructions, ...context, text].join("\n\n");
    const attachments = zcodeImageAttachments(images);
    if (steer) {
      const turn = thread.turn;
      yield* providerCall(() =>
        this.#call("session/send", {
          sessionId: thread.id,
          content,
          ...(modelSelection ? { modelSelection } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
          ...(turn ? { inputId: turn.id } : {}),
        }),
      );
      return { turn: { id: turn?.id ?? randomUUID(), status: "inProgress" } };
    }
    const started = Deferred.makeUnsafe<string>();
    const turn: ZCodeTurn = {
      id: randomUUID(),
      startedAt: Date.now() / 1_000,
      items: new Map(),
      stopped: false,
      textProduced: false,
      started,
    };
    thread.turn = turn;
    yield* providerCall(() =>
      this.#call("session/send", {
        sessionId: thread.id,
        content,
        ...(modelSelection ? { modelSelection } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      }),
    ).pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          if (thread.turn === turn) thread.turn = null;
        }),
      ),
    );
    const turnId = yield* Effect.tryPromise({
      try: () =>
        Promise.race([
          Effect.runPromise(Deferred.await(started)),
          new Promise<string>((_, reject) =>
            setTimeout(() => reject(new RequestTimeoutError("ZCode", "turn/start")), ZCODE_TURN_START_TIMEOUT_MS),
          ),
        ]),
      catch: providerFailure,
    }).pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          if (thread.turn === turn) thread.turn = null;
        }),
      ),
    );
    if (thread.turn === turn) turn.id = turnId;
    return { turn: { id: turnId, status: "inProgress" } };
  });

  notify(_method: string, _params?: unknown): void {
    /* ZCode app-server does not need client notifications. */
  }

  respond(id: RequestId, result: unknown): void {
    this.#requests.resolve(id, result);
  }

  respondError(id: RequestId, error: RpcError): void {
    this.#requests.reject(id, error);
  }

  #reply(id: RequestId, result: unknown): void {
    if (!this.#process) return;
    try {
      this.#send({ id, result });
    } catch {
      /* the app-server closed while the reply was in flight */
    }
  }

  #replyError(id: RequestId, error: RpcError): void {
    if (!this.#process) return;
    try {
      this.#send({ id, error });
    } catch {
      /* the app-server closed while the reply was in flight */
    }
  }

  #spawn(): void {
    this.#decoder = new JsonLineDecoder();
    const stateRoot = this.#options.providerStateDirectory ?? join(process.cwd(), ".openbot-zcode");
    const stateDir = join(stateRoot, "zcode");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const settingsPath = join(stateDir, "setting.json");
    writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          modelStream: { idleTimeoutMs: 600_000 },
          permission: { mode: "build", allowedTools: [], disallowedTools: [], autoApproveHighRisk: false },
          storage: { dir: stateDir, sessionDbPath: join(stateDir, "sessions.sqlite") },
          network: { timeout: 180_000 },
          features: { compact: true, rewind: false, subagent: false, skill: true, mcp: true },
          mcp: { servers: {} },
          plugins: { enabled: false, dirs: [], enabledPlugins: {}, options: {}, suppressedBuiltins: [] },
          skills: { enabled: true, includeInstructions: true, metadataBudget: 20_000, roots: [] },
          logging: { level: "warn", format: "text" },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    const direct = cliSpawnTarget(this.#cli.executable, ["app-server"]);
    const target = this.#options.confine ? this.#options.confine(direct) : direct;
    const env = {
      ...process.env,
      ...cliPathEnvironment(this.#cli),
      ...this.#options.env,
      ...this.#options.extraEnv?.(),
      ZCODE_CLI_SETTINGS_FILE: settingsPath,
      ZCODE_APP_SERVER_AUTH_MODE: "standalone",
      ZCODE_DISABLE_UPDATE_CHECK: "1",
      NO_UPDATE_NOTIFIER: "1",
    };
    let child: StreamedProcess;
    if (this.#options.launchProcess) {
      child = this.#options.launchProcess({
        command: target.command,
        args: target.args,
        env,
        windowsVerbatimArguments: target.windowsVerbatimArguments,
      });
    } else {
      const spawned = spawn(target.command, target.args, {
        stdio: ["pipe", "pipe", "pipe"],
        env,
        windowsVerbatimArguments: target.windowsVerbatimArguments,
        windowsHide: true,
        detached: PROVIDER_PROCESS_GROUP,
      });
      endProcessGroupOnExit(spawned);
      registerProviderProcess(spawned, this.provider);
      child = spawned;
    }
    this.#process = child;
    const diagnostics = createDiagnosticStream({
      redact: (text) => this.#redact(text),
      emit: (message) => this.emit("diagnostic", message),
    });
    child.stdout.on("data", (chunk: Buffer) => {
      try {
        for (const message of this.#decoder.push(chunk)) this.#handleMessage(message);
      } catch (error) {
        this.#fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
    child.stderr.on("data", (chunk: Buffer) => diagnostics.push(chunk.toString("utf8")));
    child.once("error", (error: Error) => this.#fail(error));
    child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      diagnostics.flush();
      if (this.#stopping) return;
      this.#fail(new Error(`ZCode app-server exited (${code ?? signal ?? "unknown"}).`));
    });
    this.emit("diagnostic", `ZCode app-server started (${this.#cli.version}).`);
  }

  #handleMessage(message: unknown): void {
    if (!isRecord(message)) return;
    const method = getString(message, "method");
    const rawId = message.id;
    const id = typeof rawId === "string" || typeof rawId === "number" ? rawId : undefined;
    if (method && id !== undefined) {
      void this.#handleServerRequest(id, method, message.params);
      return;
    }
    if (method) {
      if (method === "session/event") this.#handleSessionEvent(message.params);
      else if (method === "session/lifecycle/changed") {
        const state = getString(message.params, "state");
        if (state === "stopped" || state === "failed") {
          const sessionId = getString(message.params, "sessionId");
          const thread = sessionId ? this.#threads.get(sessionId) : null;
          if (thread?.turn) this.#finishTurn(thread, "failed", getString(message.params, "lastError") ?? undefined);
        }
      }
      return;
    }
    if (id === undefined) return;
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    const error = message.error;
    if (isRecord(error)) {
      pending.reject(new Error(getString(error, "message") ?? "ZCode request failed."));
    } else {
      pending.resolve(message.result);
    }
  }

  async #handleServerRequest(id: RequestId, method: string, params: unknown): Promise<void> {
    try {
      switch (method) {
        case "session/requestRuntimePreferences":
          this.#reply(id, {
            nativeSearchEnhancementsEnabled: false,
            toolSearchMode: "off",
            totalTokensReminderEnabled: false,
            agentAlwaysBackgroundEnabled: true,
            memoryEnabled: false,
            askUserQuestionAutoResolutionEnabled: false,
          });
          return;
        case "session/readReplyLanguage":
          this.#reply(id, { language: null });
          return;
        case "interaction/requestOfficialMcpAuthHeaders":
          this.#reply(id, { ok: false, reason: "official_auth_unavailable" });
          return;
        case "interaction/requestProviderRuntimeHeaders":
          this.#reply(id, { headersApplied: false, errorMessage: "ZCode uses its own sign-in." });
          return;
        case "interaction/requestPermission": {
          const sessionId = getString(params, "sessionId") ?? "";
          const turnId = getString(params, "turnId") ?? undefined;
          const toolName = getString(params, "toolName") ?? "tool";
          const input = isRecord(params) ? params.input : undefined;
          const command = isRecord(input) && typeof input.command === "string" ? input.command : toolName;
          const key = getString(params, "requestId") ?? `${sessionId}:${getString(params, "toolCallId") ?? toolName}`;
          let approval = this.#approvals.get(key);
          if (!approval) {
            approval = Effect.runPromise(
              this.#requests.call("item/commandExecution/requestApproval", {
                threadId: sessionId,
                turnId,
                command,
                reason: getString(params, "reason") ?? toolName,
                toolName,
              }),
            );
            this.#approvals.set(key, approval);
            void approval.then(
              () => this.#approvals.delete(key),
              () => this.#approvals.delete(key),
            );
          }
          const answer = await approval;
          const decision = getString(answer, "decision");
          const options = getArray(params, "options").filter(isRecord);
          const wantsAlways = decision === "acceptForSession";
          const allowOptions = options.filter((option) => {
            const response = isRecord(option.response) ? option.response : null;
            return getString(response, "decision") === "allow";
          });
          const chosen =
            allowOptions.find((option) =>
              new RegExp(wantsAlways ? "always" : "once", "iu").test(
                `${getString(option, "kind") ?? ""} ${getString(option, "name") ?? ""}`,
              ),
            ) ?? allowOptions[0];
          const allow = decision === "accept" || decision === "acceptForSession";
          const reply =
            allow && chosen && isRecord(chosen.response) ? chosen.response : { decision: allow ? "allow" : "deny" };
          this.#reply(id, reply);
          return;
        }
        case "interaction/requestUserInput": {
          const sessionId = getString(params, "sessionId") ?? "";
          const turnId = getString(params, "turnId") ?? undefined;
          const rawQuestions = getArray(params, "questions");
          const questions = (rawQuestions.length > 0 ? rawQuestions : [params]).flatMap((item, index) => {
            if (!isRecord(item)) return [];
            const question = getString(item, "question") ?? getString(item, "prompt") ?? "";
            const options = getArray(item, "options").flatMap((option) => {
              const label = getString(option, "label");
              return label ? [{ label, description: getString(option, "description") ?? undefined }] : [];
            });
            return question
              ? [{ id: `q${index}`, header: getString(item, "header") ?? "Question", question, options }]
              : [];
          });
          const response = await Effect.runPromise(
            this.#requests.call("item/tool/requestUserInput", { threadId: sessionId, turnId, questions }),
          );
          const raw = isRecord(response) && isRecord(response.answers) ? response.answers : {};
          const answers: Record<string, string> = {};
          for (const question of questions) {
            const values = getArray(raw, question.id).filter((value): value is string => typeof value === "string");
            if (values.length > 0) answers[question.question] = values.join(", ");
          }
          this.#reply(id, { action: "accept", content: { answers } });
          return;
        }
        case "interaction/requestCredentialCipher":
          this.#replyError(id, { code: -32601, message: "ZCode plugin credentials are not used." });
          return;
        default:
          this.#replyError(id, { code: -32601, message: `Unsupported ZCode request: ${method}` });
      }
    } catch (error) {
      this.#replyError(id, { code: -32603, message: error instanceof Error ? error.message : String(error) });
    }
  }

  #handleSessionEvent(params: unknown): void {
    const sessionId = getString(params, "sessionId");
    if (!sessionId) return;
    const thread = this.#threads.get(sessionId);
    if (!thread) return;
    const type = getString(params, "type");
    const payload = isRecord(params) ? params.payload : undefined;
    const turnId = getString(params, "turnId") ?? getString(payload, "turnId") ?? thread.turn?.id;
    if (thread.compacting) {
      if (type === "turn.completed" || type === "turn.failed") {
        thread.compacting = false;
        const waiter = this.#compactWaiters.get(thread.id);
        this.#compactWaiters.delete(thread.id);
        if (waiter)
          Effect.runFork(
            Deferred.succeed(waiter, type === "turn.completed" && getString(payload, "resultType") !== "cancelled"),
          );
        return;
      }
      if (
        type === "turn.started" ||
        type === "model.streaming" ||
        type === "tool.updated" ||
        type === "message.upserted" ||
        type === "part.started" ||
        type === "part.delta" ||
        type === "part.upserted" ||
        type === "message.removed" ||
        type === "part.removed" ||
        type === "checkpoint.created"
      )
        return;
    }
    switch (type) {
      case "turn.started": {
        if (!turnId) return;
        const turn = thread.turn;
        if (turn) {
          turn.id = turnId;
          Effect.runFork(Deferred.succeed(turn.started, turnId));
        } else {
          const started = Deferred.makeUnsafe<string>();
          Effect.runFork(Deferred.succeed(started, turnId));
          thread.turn = {
            id: turnId,
            startedAt: Date.now() / 1_000,
            items: new Map(),
            stopped: false,
            textProduced: false,
            started,
          };
        }
        this.#notify(thread, "turn/started", { turn: { id: turnId, status: "inProgress" } });
        return;
      }
      case "model.streaming": {
        if (!thread.turn || !turnId) return;
        const kind = getString(payload, "kind");
        const delta = getString(payload, "delta") ?? "";
        if (!delta) return;
        if (kind === "text_delta") {
          const itemId = getString(payload, "assistantMessageId") ?? `${turnId}:text`;
          this.#ensureItem(thread, turnId, itemId, "agentMessage");
          thread.turn.textProduced = true;
          this.#notify(thread, "item/agentMessage/delta", { turnId, itemId, delta });
        } else if (kind === "reasoning_delta") {
          const itemId = `${getString(payload, "assistantMessageId") ?? turnId}:reasoning`;
          this.#ensureItem(thread, turnId, itemId, "reasoning");
          this.#notify(thread, "item/reasoning/summaryTextDelta", { turnId, itemId, delta, summaryIndex: 0 });
        }
        return;
      }
      case "tool.updated": {
        if (!thread.turn || !turnId) return;
        this.#handleToolUpdated(thread, turnId, payload);
        return;
      }
      case "turn.completed": {
        if (!thread.turn || !turnId) return;
        const responseText = getString(payload, "response") ?? "";
        if (!thread.turn.textProduced && responseText.trim()) {
          const itemId = `${turnId}:text`;
          this.#ensureItem(thread, turnId, itemId, "agentMessage");
          this.#notify(thread, "item/agentMessage/delta", { turnId, itemId, delta: responseText });
        }
        const usage = getObject(payload, "usage");
        const inputTokens = usage ? (getNumber(usage, "inputTokens") ?? 0) : 0;
        const outputTokens = usage ? (getNumber(usage, "outputTokens") ?? 0) : 0;
        if (usage)
          this.#notify(thread, "openbot/usage", {
            turnId,
            usage: {
              inputTokens,
              outputTokens,
              cachedReadTokens: getNumber(usage, "cacheReadTokens") ?? 0,
              cachedWriteTokens: getNumber(usage, "cacheWriteTokens") ?? 0,
            },
          });
        this.#notify(thread, "thread/tokenUsage/updated", {
          tokenUsage: {
            last: { totalTokens: inputTokens + outputTokens },
            modelContextWindow: this.#model(thread.model)?.contextWindow ?? 1_000_000,
            estimated: true,
          },
        });
        const resultType = getString(payload, "resultType");
        const status =
          resultType === "cancelled" ? "interrupted" : resultType && resultType !== "success" ? "failed" : "completed";
        this.#finishTurn(thread, status);
        return;
      }
      case "turn.failed": {
        if (!thread.turn) return;
        const error = getObject(payload, "error");
        this.#finishTurn(thread, "failed", getString(error, "message") ?? "The ZCode turn failed.");
        return;
      }
      default:
        return;
    }
  }

  #handleToolUpdated(thread: ZCodeThread, turnId: string, payload: unknown): void {
    const id = getString(payload, "toolCallId");
    if (!id) return;
    const kind = getString(payload, "kind");
    const tool = getString(payload, "toolName") ?? thread.turn?.items.get(id)?.tool ?? "tool";
    const existing = thread.turn?.items.get(id);
    if (kind === "scheduled" || kind === "started") {
      const item: ThreadItem = {
        ...existing,
        id,
        type: "dynamicToolCall",
        tool,
        arguments: isRecord(payload) ? payload.input : existing?.arguments,
        status: "inProgress",
      };
      thread.turn?.items.set(id, item);
      if (!existing) this.#notify(thread, "item/started", { turnId, item });
      return;
    }
    if (kind === "result" || kind === "error") {
      const result = isRecord(payload) ? payload.result : undefined;
      const item: ThreadItem = {
        ...existing,
        id,
        type: "dynamicToolCall",
        tool,
        status: kind === "error" || (isRecord(result) && result.success === false) ? "failed" : "completed",
        contentItems: [
          {
            type: "inputText",
            text:
              kind === "error"
                ? (getString(getObject(payload, "error"), "message") ?? "The tool failed.")
                : toolResultText(result),
          },
        ],
      };
      thread.turn?.items.set(id, item);
      if (!existing) this.#notify(thread, "item/started", { turnId, item: { ...item, status: "inProgress" } });
      this.#notify(thread, "item/completed", { turnId, item });
    }
  }

  #ensureItem(thread: ZCodeThread, turnId: string, itemId: string, type: string): void {
    if (!thread.turn || thread.turn.items.has(itemId)) return;
    const item: ThreadItem = { id: itemId, type, text: "" };
    thread.turn.items.set(itemId, item);
    this.#notify(thread, "item/started", { turnId, item });
  }

  #finishTurn(thread: ZCodeThread, status: string, failure?: string): void {
    const turn = thread.turn;
    if (!turn) return;
    thread.turn = null;
    if (failure)
      this.#notify(thread, "error", {
        turnId: turn.id,
        error: { message: this.#redact(failure) },
        willRetry: false,
      });
    this.#notify(thread, "turn/completed", { turn: { id: turn.id, status } });
  }

  #notify(thread: ZCodeThread, method: string, params: ZCodeNotificationParams): void {
    this.emit("notification", { method, params: { threadId: thread.id, ...params } });
  }

  #call(
    method: string,
    params: unknown,
    timeoutMs = this.#options.requestTimeoutMs ?? ZCODE_REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    if (!this.#process) return Promise.reject(new Error("ZCode is not running."));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new RequestTimeoutError("ZCode", method));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.#send({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  #send(message: unknown): void {
    const child = this.#process;
    if (!child || child.stdin.destroyed) throw new Error("ZCode is not running.");
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #rejectPending(error: Error): void {
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.#pending.delete(id);
    }
  }

  #fail(error: Error): void {
    if (!this.#running) return;
    this.#running = false;
    this.#rejectPending(error);
    this.#requests.rejectAll(error.message);
    for (const waiter of this.#compactWaiters.values()) Effect.runFork(Deferred.succeed(waiter, false));
    this.#compactWaiters.clear();
    for (const thread of this.#threads.values()) {
      if (thread.turn) this.#finishTurn(thread, "failed", error.message);
    }
    this.#process = null;
    this.emit("exit", error);
  }

  async #kill(child: StreamedProcess): Promise<void> {
    await Effect.runPromise(endProcessTree(child).pipe(Effect.ignore));
  }

  #redact(text: string): string {
    const secrets = [...this.#secrets, ...mcpSecretValues(this.#options.mcpServers?.() ?? [])];
    let value = text;
    for (const secret of secrets) {
      if (!secret) continue;
      value = value.split(secret).join("***");
    }
    return redactText(value);
  }
}

function isToolResult(value: unknown): value is DynamicToolResult {
  return (
    isRecord(value) &&
    typeof value.success === "boolean" &&
    Array.isArray(value.contentItems) &&
    value.contentItems.every(
      (item) =>
        isRecord(item) &&
        ((item.type === "inputText" && isString(item.text)) || (item.type === "inputImage" && isString(item.imageUrl))),
    )
  );
}

function isNamespace(value: unknown): value is DynamicToolNamespace {
  return (
    isRecord(value) &&
    value.type === "namespace" &&
    isString(value.name) &&
    Array.isArray(value.tools) &&
    value.tools.every(
      (tool) => isRecord(tool) && tool.type === "function" && isString(tool.name) && isRecord(tool.inputSchema),
    )
  );
}

function workspaceRef(cwd: string): { workspacePath: string; workspaceKey: string } {
  return {
    workspacePath: cwd,
    workspaceKey: createHash("sha256").update(cwd).digest("hex").slice(0, 32),
  };
}

function zcodePermissionMode(approvalPolicy: string | null, sandbox: string | null): "guarded" | "yolo" | "build" {
  if (approvalPolicy === "untrusted") return "guarded";
  if (sandbox === "danger-full-access") return "yolo";
  return "build";
}

function zcodeThoughtLevel(entry: ZCodeModel, effort: string | null): string | null {
  if (!effort) return null;
  const normalized =
    effort === "none"
      ? "none"
      : effort === "minimal" || effort === "low"
        ? "low"
        : effort === "medium" || effort === "high"
          ? "high"
          : "max";
  return entry.thoughtLevels[normalized] ?? entry.thoughtLevels[entry.defaultLevel] ?? null;
}

function promptParts(params: unknown): { text: string; images: string[] } {
  const text: string[] = [];
  const images: string[] = [];
  for (const item of getArray(params, "input")) {
    if (!isRecord(item)) continue;
    if (item.type === "text" && typeof item.text === "string") text.push(item.text);
    else if (item.type === "localImage" && typeof item.path === "string") images.push(item.path);
  }
  return { text: text.join("\n"), images };
}

function zcodeImageAttachments(paths: readonly string[]): ZCodeImageAttachment[] {
  return paths.map((path) => ({
    kind: "image",
    localPath: path,
    filename: basename(path),
    mimeType: attachmentMimeTypeForName(path) ?? "image/*",
  }));
}

function zcodeReasoningLevel(value: string | null): AgentReasoningEffort | null {
  switch (value) {
    case "disabled":
    case "none":
      return "none";
    case "enabled":
      return "high";
    case "minimal":
    case "low":
    case "medium":
    case "high":
    case "xhigh":
    case "max":
    case "ultra":
      return value;
    default:
      return null;
  }
}

function zcodeCatalog(model: DynamicRecord | null): { models: ZCodeModel[]; providers: Map<string, string> } {
  const models: ZCodeModel[] = [];
  const providers = new Map<string, string>();
  const seen = new Set<string>();
  for (const item of getArray(model, "available")) {
    if (!isRecord(item)) continue;
    const ref = getObject(item, "ref");
    const id = getString(ref, "modelId");
    const providerId = getString(ref, "providerId");
    if (!id || !providerId || seen.has(id)) continue;
    seen.add(id);
    const known = zcodeModel(id);
    const reasoning = getObject(item, "reasoning");
    const levels: AgentReasoningEffort[] = [];
    const thoughtLevels: Record<string, string> = {};
    for (const level of getArray(reasoning, "levels")) {
      const raw = getString(level, "value");
      const normalized = zcodeReasoningLevel(raw);
      if (!raw || !normalized || thoughtLevels[normalized]) continue;
      levels.push(normalized);
      thoughtLevels[normalized] = raw;
    }
    const defaultLevel =
      zcodeReasoningLevel(getString(reasoning, "defaultLevel")) ?? levels.at(-1) ?? known?.defaultLevel ?? "high";
    const supportsImage = getObject(getObject(item, "properties"), "inputFormat")?.supportsImage === true;
    const inputs = known ? known.inputs : supportsImage ? (["image"] as const) : undefined;
    models.push({
      id,
      name: getString(item, "label") ?? known?.name ?? id,
      contextWindow: getNumber(item, "contextWindow") ?? known?.contextWindow ?? 200_000,
      maxOutputTokens: getNumber(item, "maxOutputTokens") ?? known?.maxOutputTokens ?? 128_000,
      ...(inputs && inputs.length > 0 ? { inputs: [...inputs] } : {}),
      levels: levels.length > 0 ? levels : (known?.levels ?? ["none", "high", "max"]),
      defaultLevel,
      thoughtLevels:
        Object.keys(thoughtLevels).length > 0 ? thoughtLevels : (known?.thoughtLevels ?? { none: "disabled" }),
    });
    providers.set(id, providerId);
  }
  return { models, providers };
}

function zcodeModel(id: string | null): ZCodeModel | undefined {
  return id ? ZCODE_MODELS.find((model) => model.id === id) : undefined;
}

function toolResultText(result: unknown): string {
  if (!isRecord(result)) return typeof result === "string" ? result : "";
  const content = getArray(result, "content");
  const text = content.flatMap((item) => (isRecord(item) && typeof item.text === "string" ? [item.text] : []));
  if (text.length > 0) return text.join("\n");
  try {
    return JSON.stringify(result);
  } catch {
    return "";
  }
}

function getObject(value: unknown, key: string): DynamicRecord | null {
  return isRecord(value) && isRecord(value[key]) ? value[key] : null;
}

function getNumber(value: unknown, key: string): number | null {
  return isRecord(value) && typeof value[key] === "number" ? value[key] : null;
}
