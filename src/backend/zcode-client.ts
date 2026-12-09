import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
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
import { zcodeDataDirectory } from "./process-confinement";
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
import { readZCodeUsage, zcodeActiveProvider, zcodeCredentialsPath, zcodeSignedIn } from "./zcode-usage";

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
  completedItems: Set<string>;
  completedModelResponses: Set<string>;
  currentModelRequestId: string | null;
  responseIndex: number;
  awaitingNewResponse: boolean;
  lastEventSeq: number | null;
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
  mcp: LocalMcpSession | null;
  turn: ZCodeTurn | null;
  compacting: boolean;
  nativeCompactTurnId: string | null;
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

interface CompactWaiter {
  deferred: Deferred.Deferred<boolean>;
  nativeTurnId: string | null;
  inputId: string;
  startedTurnId: string | null;
  terminal: Map<string, { inputId: string | null; success: boolean }>;
}

export interface ZCodeProviderOptions {
  requestTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  confine?(target: SpawnTarget): SpawnTarget;
  mcpServers?: McpServerSource;
  reportMcpDrops?: McpDropReporter;
  mcpToolRuntimes?: McpToolRuntimeSource;
  mcpEndpoint?: McpEndpointSource;
  providerStateDirectory?: string;
  profileGeneration?: boolean;
  removeProviderStateDirectoryOnStop?: boolean;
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
  readonly #compactWaiters = new Map<string, CompactWaiter>();
  #catalog: {
    models: ZCodeModel[];
    providers: Map<string, string>;
    at: number;
    activeProvider: ReturnType<typeof zcodeActiveProvider>;
  } | null = null;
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
    if (this.#process) throw new Error("Stop the previous ZCode process before starting it again.");
    this.#stopping = false;
    this.#spawn();
    this.#running = true;
  }

  readonly stop = Effect.fn("ZCodeAgentClient.stop")(function* (this: ZCodeAgentClient) {
    this.#running = false;
    this.#stopping = true;
    this.#requests.rejectAll("ZCode stopped.");
    for (const waiter of this.#compactWaiters.values()) Effect.runFork(Deferred.succeed(waiter.deferred, false));
    this.#compactWaiters.clear();
    for (const thread of this.#threads.values()) thread.closed = true;
    this.#threads.clear();
    this.#rejectPending(new Error("ZCode stopped."));
    const child = this.#process;
    this.#process = null;
    if (child) yield* providerCall(() => this.#kill(child));
    yield* this.#bridge.close().pipe(Effect.ignore);
    const stateDirectory = this.#options.providerStateDirectory;
    if (this.#options.removeProviderStateDirectoryOnStop && stateDirectory)
      yield* providerSync(() => rmSync(stateDirectory, { recursive: true, force: true })).pipe(Effect.ignore);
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
    thread.mcp?.close();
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
          account: zcodeSignedIn(this.#effectiveEnv()) ? { type: "zcode", email: null } : null,
          requiresOpenaiAuth: false,
        };
        break;
      case "account/rateLimits/read": {
        const usage = yield* readZCodeUsage(this.#effectiveEnv()).pipe(
          Effect.catch(() => Effect.succeed({ limits: [] })),
        );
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
        this.#registerCatalog(catalog);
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
        yield* this.#compact(thread);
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
    const profileGeneration = this.#options.profileGeneration === true;
    if (!profileGeneration && isRecord(params) && params.profileGeneration === true)
      return yield* providerFailure(new Error("ZCode profile generation requires an isolated client."));
    if (profileGeneration && resume)
      return yield* providerFailure(new Error("ZCode profile sessions cannot be resumed."));
    if (!this.#process) this.#spawn();
    const catalog = yield* this.#listCatalog();
    this.#registerCatalog(catalog);
    const requestedId = resume ? getString(params, "threadId") : null;
    const pendingSessionId = resume ? null : `sess_${randomUUID()}`;
    let mcpThreadId = requestedId ?? "";
    const mcp = profileGeneration
      ? null
      : yield* this.#bridge
          .createSession(
            requestedId ?? randomUUID(),
            getArray(params, "dynamicTools").filter(isNamespace),
            () => this.#threads.get(mcpThreadId)?.turn?.id ?? null,
            (call, signal, detachAfterMs) => this.#callTool(call, signal, detachAfterMs),
          )
          .pipe(Effect.mapError(providerFailure));
    let sessionToClose = pendingSessionId;
    const client = this;
    return yield* Effect.gen(function* () {
      const handoff = profileGeneration
        ? { servers: {}, dropped: [] }
        : claudeMcpServers(
            yield* usableMcpServers(
              agentMcpServers(client.#options.mcpServers?.(mcpAgentParam(params)) ?? [], computerUseParam(params)),
              client.#options.mcpToolRuntimes?.(),
              client.#options.mcpEndpoint,
              mcpAgentParam(params),
            ).pipe(Effect.mapError(providerFailure)),
          );
      if (!profileGeneration) client.#options.reportMcpDrops?.(client.provider, handoff.dropped);
      const mcpServers = [
        ...(mcp?.servers ?? []).map((server) => ({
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
      const mode = profileGeneration
        ? "guarded"
        : zcodePermissionMode(getString(params, "approvalPolicy"), getString(params, "sandbox"));
      const startEntry = client.#model(model);
      const startEffort = startEntry
        ? zcodeThoughtLevel(startEntry, getString(params, "effort") ?? startEntry.defaultLevel)
        : null;
      const startSelection =
        model && client.#modelProviders.has(model) && startEffort
          ? {
              providerId: client.#modelProviders.get(model),
              modelId: model,
              options: { reasoningLevel: startEffort },
            }
          : null;
      let response: unknown;
      response = yield* providerCall(() =>
        resume
          ? client.#call(
              "session/resume",
              {
                sessionId: requestedId,
                workspace: workspaceRef(cwd),
                mcpServers,
              },
              timeoutMs ?? ZCODE_START_TIMEOUT_MS,
            )
          : client.#call(
              "session/create",
              {
                sessionId: pendingSessionId,
                workspace: workspaceRef(cwd),
                titleGenerationEnabled: false,
                mcpServers,
                mode,
                ...(profileGeneration ? { persistence: "deferred", toolAllowlist: [] } : {}),
                ...(startSelection ? { model: startSelection } : {}),
              },
              timeoutMs ?? ZCODE_START_TIMEOUT_MS,
            ),
      );
      const sessionId = resume ? requestedId : getString(getObject(response, "session"), "sessionId");
      if (!sessionId) return yield* providerFailure(new Error("ZCode did not return a session id."));
      sessionToClose = sessionId;
      if (resume)
        yield* providerCall(() => client.#call("session/setMode", { sessionId, mode }, 30_000)).pipe(Effect.ignore);
      mcpThreadId = sessionId;
      mcp?.setThreadId(sessionId);
      const settings = getObject(response, "settings");
      const actualCatalog = zcodeCatalog(getObject(settings, "model"));
      client.#registerCatalog(actualCatalog);
      const actualEntry = client.#model(model);
      const actualEffort = actualEntry
        ? zcodeThoughtLevel(actualEntry, getString(params, "effort") ?? actualEntry.defaultLevel)
        : startEffort;
      const actualProviderId = model ? client.#modelProviders.get(model) : undefined;
      const selectedModel =
        model && actualProviderId && actualEffort
          ? {
              providerId: actualProviderId,
              modelId: model,
              options: { reasoningLevel: actualEffort },
            }
          : null;
      if (model && !selectedModel)
        return yield* providerFailure(new Error(`ZCode does not have a usable provider for ${model}.`));
      if (selectedModel && !resume) {
        const current = getObject(getObject(response, "session"), "model");
        if (getString(current, "modelId") !== model || getString(current, "providerId") !== selectedModel.providerId) {
          yield* providerCall(() =>
            client.#call("session/setModel", {
              sessionId,
              model: selectedModel,
              persistAsWorkspaceLastUsed: false,
            }),
          );
          const verified = yield* providerCall(() => client.#call("session/read", { sessionId }, 15_000));
          const snapshot = getObject(verified, "snapshot") ?? (isRecord(verified) ? verified : null);
          const activeModel = getObject(snapshot, "session");
          const verifiedModel = getObject(activeModel, "model");
          const selected = getString(verifiedModel, "modelId");
          if (selected !== model || getString(verifiedModel, "providerId") !== selectedModel.providerId)
            return yield* providerFailure(
              new Error(`ZCode selected ${selected ?? "an unknown model"} instead of ${model}.`),
            );
        }
      }
      yield* providerCall(() =>
        client.#call("session/subscribe", {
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
        nativeCompactTurnId: null,
        closed: false,
      };
      client.#threads.set(sessionId, thread);
      return thread;
    }).pipe(
      Effect.onExit((exit) => {
        if (exit._tag === "Success") return Effect.void;
        return Effect.gen(function* () {
          mcp?.close();
          if (sessionToClose) {
            const sessionId = sessionToClose;
            yield* providerCall(() => client.#call("session/close", { sessionId }, 10_000)).pipe(Effect.ignore);
          }
        });
      }),
    );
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
    const activeProvider = zcodeActiveProvider(this.#effectiveEnv());
    if (this.#catalog && this.#catalog.activeProvider === activeProvider && now - this.#catalog.at < 5 * 60_000)
      return this.#catalog;
    const cwd = join(this.#options.providerStateDirectory ?? process.cwd(), "catalog");
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    const probe = yield* providerCall(() =>
      this.#call(
        "session/create",
        {
          workspace: workspaceRef(cwd),
          titleGenerationEnabled: false,
          persistence: "deferred",
          toolAllowlist: [],
        },
        30_000,
      ),
    );
    const sessionId = getString(getObject(probe, "session"), "sessionId");
    const settings = getObject(probe, "settings");
    const catalog = zcodeCatalog(getObject(settings, "model"));
    if (sessionId) yield* providerCall(() => this.#call("session/close", { sessionId }, 10_000)).pipe(Effect.ignore);
    this.#catalog = { ...catalog, at: now, activeProvider };
    this.#registerCatalog(catalog);
    return catalog;
  });

  #registerCatalog(catalog: { models: ZCodeModel[]; providers: Map<string, string> }): void {
    this.#models.clear();
    this.#modelProviders.clear();
    for (const model of catalog.models) this.#models.set(model.id, model);
    for (const [modelId, providerId] of catalog.providers) this.#modelProviders.set(modelId, providerId);
  }

  #effectiveEnv(): NodeJS.ProcessEnv {
    return { ...process.env, ...cliPathEnvironment(this.#cli), ...this.#options.env };
  }

  readonly #prompt = Effect.fn("ZCodeAgentClient.prompt")(function* (
    this: ZCodeAgentClient,
    thread: ZCodeThread,
    params: unknown,
    steer: boolean,
  ) {
    if (thread.compacting || (thread.turn && !steer))
      return yield* providerFailure(new Error("The ZCode session is busy."));
    const requestedModel = getString(params, "model");
    const model = requestedModel ?? thread.model;
    const providerId = model ? this.#modelProviders.get(model) : undefined;
    const entry = this.#model(model);
    const effort = entry ? zcodeThoughtLevel(entry, getString(params, "effort") ?? entry.defaultLevel) : null;
    const modelSelection =
      model && providerId && effort ? { providerId, modelId: model, options: { reasoningLevel: effort } } : undefined;
    if (requestedModel !== null && !modelSelection)
      return yield* providerFailure(new Error(`ZCode does not have a usable provider for ${requestedModel}.`));
    if (!modelSelection && effort)
      yield* providerCall(() =>
        this.#call("session/setThoughtLevel", {
          sessionId: thread.id,
          thoughtLevel: effort,
          persistAsWorkspaceLastUsed: false,
        }),
      );
    const { text, images } = promptParts(params);
    if (images.length > 0 && !entry?.inputs?.includes("image"))
      return yield* providerFailure(new Error("This ZCode model does not accept images."));
    if (!text.trim()) return yield* providerFailure(new Error("The ZCode prompt is empty."));
    this.#turnContext.noteStop(thread.id, params);
    const contextSnapshot = this.#turnContext.snapshot(thread.id);
    const instructionsWereSent = thread.instructionsSent;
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
      ).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            this.#turnContext.restore(thread.id, contextSnapshot);
            thread.instructionsSent = instructionsWereSent;
          }),
        ),
      );
      if (modelSelection) thread.model = modelSelection.modelId;
      return { turn: { id: turn?.id ?? randomUUID(), status: "inProgress" } };
    }
    const started = Deferred.makeUnsafe<string>();
    const turn: ZCodeTurn = {
      id: randomUUID(),
      startedAt: Date.now() / 1_000,
      items: new Map(),
      completedItems: new Set(),
      completedModelResponses: new Set(),
      currentModelRequestId: null,
      responseIndex: 0,
      awaitingNewResponse: false,
      lastEventSeq: null,
      stopped: false,
      textProduced: false,
      started,
    };
    thread.turn = turn;
    yield* providerCall(async () => {
      if (this.#options.profileGeneration) {
        const response = await this.#call("v4/command", {
          workspace: workspaceRef(thread.cwd),
          commandId: turn.id,
          clientId: "openbot-profile",
          sessionId: thread.id,
          issuedAt: Date.now(),
          type: "sendText",
          payload: {
            text: content,
            mode: "guarded",
            planEnabled: true,
            ...(modelSelection ? { modelSelection } : {}),
            ...(attachments.length > 0
              ? {
                  attachments: attachments.map(({ localPath, filename, mimeType }) => ({
                    ref: localPath,
                    fileName: filename,
                    mime: mimeType,
                    bytes: statSync(localPath).size,
                  })),
                }
              : {}),
          },
        });
        if (getString(getObject(response, "result"), "type") !== "inputAccepted")
          throw new Error("ZCode did not accept the profile prompt.");
        return;
      }
      await this.#call("session/send", {
        sessionId: thread.id,
        content,
        ...(modelSelection ? { modelSelection } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      });
    }).pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          if (thread.turn === turn) thread.turn = null;
          this.#turnContext.restore(thread.id, contextSnapshot);
          thread.instructionsSent = instructionsWereSent;
        }),
      ),
    );
    if (modelSelection) thread.model = modelSelection.modelId;
    const turnId = yield* Deferred.await(started).pipe(
      Effect.timeoutOrElse({
        duration: ZCODE_TURN_START_TIMEOUT_MS,
        orElse: () => providerFailure(new RequestTimeoutError("ZCode", "turn/start")),
      }),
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
    return;
  }

  readonly #compact = Effect.fn("ZCodeAgentClient.compact")(function* (this: ZCodeAgentClient, thread: ZCodeThread) {
    if (thread.turn || thread.compacting) return yield* providerFailure(new Error("The ZCode session is busy."));
    const waiter: CompactWaiter = {
      deferred: Deferred.makeUnsafe<boolean>(),
      inputId: randomUUID(),
      nativeTurnId: null,
      startedTurnId: thread.nativeCompactTurnId,
      terminal: new Map(),
    };
    this.#compactWaiters.set(thread.id, waiter);
    thread.compacting = true;
    try {
      const sessionId = thread.id;
      const result = yield* providerCall(() =>
        this.#call("session/compact", { sessionId, inputId: waiter.inputId }, 120_000),
      );
      const state = getString(getObject(result, "compact"), "state");
      if (state !== "accepted" && state !== "already_running")
        return yield* providerFailure(new Error("ZCode did not accept the compaction request."));
      let nativeTurnId = zcodeActiveCompactTurn(getObject(result, "snapshot"));
      if (!nativeTurnId) {
        const current = yield* providerCall(() => this.#call("session/read", { sessionId }, 15_000)).pipe(
          Effect.option,
        );
        if (current._tag === "Some")
          nativeTurnId = zcodeActiveCompactTurn(getObject(current.value, "snapshot") ?? current.value);
      }
      const matchingTerminal = [...waiter.terminal].find(([, event]) => event.inputId === waiter.inputId);
      waiter.nativeTurnId ??= matchingTerminal?.[0] ?? nativeTurnId ?? waiter.startedTurnId;
      const terminal = waiter.nativeTurnId ? waiter.terminal.get(waiter.nativeTurnId) : undefined;
      if (terminal) yield* Deferred.succeed(waiter.deferred, terminal.success);
      const completion = waiter.deferred;
      const completed = yield* Deferred.await(completion).pipe(
        Effect.timeoutOrElse({
          duration: 120_000,
          orElse: () => providerFailure(new RequestTimeoutError("ZCode", "session/compact")),
        }),
      );
      if (!completed) return yield* providerFailure(new Error("ZCode compaction failed."));
      thread.instructionsSent = false;
      this.#turnContext.noteCompaction(thread.id);
      this.#refreshContextUsage(thread);
    } finally {
      thread.compacting = false;
      if (this.#compactWaiters.get(thread.id) === waiter) this.#compactWaiters.delete(thread.id);
    }
  });

  respond(id: RequestId, result: unknown): void {
    this.#requests.resolve(id, result);
  }

  respondError(id: RequestId, error: RpcError): void {
    this.#requests.reject(id, error);
  }

  #reply(id: RequestId, result: unknown): void {
    if (!this.#running || !this.#process) return;
    try {
      this.#send({ id, result });
    } catch {
      return;
    }
  }

  #replyError(id: RequestId, error: RpcError): void {
    if (!this.#running || !this.#process) return;
    try {
      this.#send({ id, error });
    } catch {
      return;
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
          permission: {
            mode: this.#options.profileGeneration ? "guarded" : "build",
            allowedTools: [],
            disallowedTools: [],
            autoApproveHighRisk: false,
          },
          storage: { dir: stateDir, sessionDbPath: join(stateDir, "sessions.sqlite") },
          network: { timeout: 180_000 },
          features: {
            compact: !this.#options.profileGeneration,
            ...(this.#options.profileGeneration ? { memory: false } : {}),
            rewind: false,
            subagent: false,
            skill: !this.#options.profileGeneration,
            mcp: !this.#options.profileGeneration,
          },
          mcp: { servers: {} },
          plugins: { enabled: false, dirs: [], enabledPlugins: {}, options: {}, suppressedBuiltins: [] },
          skills: {
            enabled: !this.#options.profileGeneration,
            includeInstructions: !this.#options.profileGeneration,
            metadataBudget: 20_000,
            roots: [],
          },
          logging: { level: "warn", format: "text" },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    if (this.#options.profileGeneration && !this.#options.confine)
      throw new Error("ZCode profile sessions require a read-only workspace sandbox.");
    const direct = cliSpawnTarget(this.#cli.executable, ["app-server"]);
    const target = this.#options.confine ? this.#options.confine(direct) : direct;
    const env = {
      ...this.#effectiveEnv(),
      ZCODE_CLI_SETTINGS_FILE: settingsPath,
      ...(this.#options.profileGeneration ? zcodeProfileEnvironment(this.#effectiveEnv(), stateRoot, stateDir) : {}),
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
      if (!this.#running || this.#process !== child) return;
      try {
        for (const message of this.#decoder.push(chunk)) this.#handleMessage(message);
      } catch {
        this.#fail(new Error("ZCode app-server sent an invalid protocol message."));
      }
    });
    child.stderr.on("data", (chunk: Buffer) => diagnostics.push(chunk.toString("utf8")));
    child.once("error", (error: Error) => {
      if (this.#process === child) this.#fail(error);
    });
    child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      diagnostics.flush();
      if (this.#process !== child) return;
      this.#process = null;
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
          if (getString(response, "action") === "skip") {
            this.#reply(id, { action: "skip" });
            return;
          }
          const raw = isRecord(response) && isRecord(response.answers) ? response.answers : {};
          const answers: Record<string, string> = {};
          for (const question of questions) {
            const values = getArray(getObject(raw, question.id), "answers").filter(
              (value): value is string => typeof value === "string",
            );
            if (values.length > 0) answers[question.question] = values.join(", ");
          }
          if (Object.keys(answers).length === 0) {
            this.#reply(id, { action: "skip" });
            return;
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
    const nativeTurnId = getString(params, "turnId") ?? getString(payload, "turnId");
    const turnId = nativeTurnId ?? thread.turn?.id;
    const seq = getNumber(params, "seq");
    if (seq !== null && thread.turn) {
      if (thread.turn.lastEventSeq !== null && seq <= thread.turn.lastEventSeq) return;
      thread.turn.lastEventSeq = seq;
    }
    const waiter = this.#compactWaiters.get(thread.id);
    if (type === "turn.started" && nativeTurnId) {
      const input = getString(payload, "input");
      if (input === "/compact" || input?.startsWith("/compact ")) {
        thread.nativeCompactTurnId = nativeTurnId;
        if (waiter) {
          waiter.startedTurnId = nativeTurnId;
          if (!waiter.nativeTurnId && getString(payload, "inputId") === waiter.inputId)
            waiter.nativeTurnId = nativeTurnId;
        }
      }
    }
    if (type === "turn.completed" || type === "turn.failed") {
      const isKnownCompact = nativeTurnId !== null && nativeTurnId === thread.nativeCompactTurnId;
      if (isKnownCompact) thread.nativeCompactTurnId = null;
      if (waiter && nativeTurnId) {
        const inputId = getString(payload, "inputId");
        const success = type === "turn.completed" && getString(payload, "resultType") === "success";
        if (!waiter.nativeTurnId) waiter.terminal.set(nativeTurnId, { inputId, success });
        if (waiter.nativeTurnId === nativeTurnId || inputId === waiter.inputId) {
          waiter.nativeTurnId = nativeTurnId;
          Effect.runFork(Deferred.succeed(waiter.deferred, success));
        }
      }
      if (isKnownCompact && !thread.turn) return;
    }
    if (waiter) return;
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
            completedItems: new Set(),
            completedModelResponses: new Set(),
            currentModelRequestId: null,
            responseIndex: 0,
            awaitingNewResponse: false,
            lastEventSeq: null,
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
          const messageId = getString(payload, "assistantMessageId");
          const itemId = messageId ?? `${turnId}:text:${thread.turn.responseIndex}`;
          if (thread.turn.completedItems.has(itemId)) return;
          if (thread.turn.awaitingNewResponse) {
            thread.turn.currentModelRequestId = null;
            thread.turn.awaitingNewResponse = false;
          }
          const item = this.#ensureItem(thread, turnId, itemId, "agentMessage");
          if (!item) return;
          item.text = `${item.text ?? ""}${delta}`;
          thread.turn.textProduced = true;
          this.#notify(thread, "item/agentMessage/delta", { turnId, itemId, delta });
        } else if (kind === "reasoning_delta") {
          const messageId = getString(payload, "assistantMessageId");
          const itemId = messageId ? `${messageId}:reasoning` : `${turnId}:reasoning:${thread.turn.responseIndex}`;
          if (thread.turn.completedItems.has(itemId)) return;
          if (thread.turn.awaitingNewResponse) {
            thread.turn.currentModelRequestId = null;
            thread.turn.awaitingNewResponse = false;
          }
          const item = this.#ensureItem(thread, turnId, itemId, "reasoning");
          if (!item) return;
          item.text = `${item.text ?? ""}${delta}`;
          this.#notify(thread, "item/reasoning/summaryTextDelta", { turnId, itemId, delta, summaryIndex: 0 });
        }
        return;
      }
      case "session.updated": {
        if (!thread.turn || !turnId || thread.turn.id !== turnId) return;
        if (!isRecord(payload)) return;
        const coreType = getString(payload, "type");
        if (coreType === "model_request_started") {
          thread.turn.currentModelRequestId = getString(payload, "requestId");
          thread.turn.awaitingNewResponse = false;
          return;
        }
        if (coreType === "model_request_completed") {
          const requestId = getString(payload, "requestId");
          if (requestId && thread.turn.completedModelResponses.has(requestId)) return;
          thread.turn.currentModelRequestId = requestId;
          thread.turn.awaitingNewResponse = false;
          return;
        }
        const content = getString(payload, "content");
        if (content === null || getString(payload, "stopReason") === null) return;
        // ZCode emits ModelComplete for each model response in the turn. It carries the
        // authoritative full text and arrives before the next tool call or turn end.
        if (getString(payload, "querySource") !== "main_turn") return;
        this.#completeModelResponse(thread, content, getString(params, "eventId"));
        return;
      }
      case "tool.updated": {
        if (!thread.turn || !turnId) return;
        this.#handleToolUpdated(thread, turnId, payload);
        return;
      }
      case "turn.completed": {
        if (!thread.turn || !turnId || thread.turn.id !== turnId) return;
        const responseText = getString(payload, "response") ?? "";
        if (!thread.turn.textProduced && responseText.trim()) {
          const item = this.#ensureItem(thread, turnId, `${turnId}:text`, "agentMessage");
          if (item) item.text = responseText;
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
        const resultType = getString(payload, "resultType");
        const status =
          resultType === "cancelled" ? "interrupted" : resultType && resultType !== "success" ? "failed" : "completed";
        this.#finishTurn(thread, status);
        this.#refreshContextUsage(thread);
        return;
      }
      case "turn.failed": {
        if (!thread.turn || !turnId || thread.turn.id !== turnId) return;
        const error = getObject(payload, "error");
        this.#finishTurn(thread, "failed", getString(error, "message") ?? "The ZCode turn failed.");
        this.#refreshContextUsage(thread);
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

  #ensureItem(thread: ZCodeThread, turnId: string, itemId: string, type: string): ThreadItem | null {
    const turn = thread.turn;
    if (!turn) return null;
    const existing = turn.items.get(itemId);
    if (existing) return existing;
    const item: ThreadItem = { id: itemId, type, text: "" };
    turn.items.set(itemId, item);
    this.#notify(thread, "item/started", { turnId, item: { ...item } });
    return item;
  }

  #completeModelResponse(thread: ZCodeThread, content: string, eventId: string | null): void {
    const turn = thread.turn;
    if (!turn) return;
    const responseKey = turn.currentModelRequestId ?? eventId;
    if (responseKey) {
      if (turn.completedModelResponses.has(responseKey)) return;
      turn.completedModelResponses.add(responseKey);
    } else if (turn.awaitingNewResponse) {
      return;
    }
    let lastText: ThreadItem | undefined;
    for (const item of turn.items.values()) {
      if (item.type !== "agentMessage" || !item.id || turn.completedItems.has(item.id)) continue;
      lastText = item;
    }
    if (!lastText && content.trim()) {
      const itemId = this.#fallbackTextItemId(turn);
      const created = this.#ensureItem(thread, turn.id, itemId, "agentMessage");
      if (created) {
        created.text = content;
        lastText = created;
      }
    }
    if (lastText && content.trim()) {
      lastText.text = content;
      turn.textProduced = true;
    }
    this.#completeOpenItems(thread, turn);
    turn.awaitingNewResponse = true;
    turn.responseIndex += 1;
  }

  #fallbackTextItemId(turn: ZCodeTurn): string {
    const base = `${turn.id}:text:${turn.responseIndex}`;
    if (!turn.items.has(base)) return base;
    let index = 2;
    while (turn.items.has(`${base}:${index}`)) index += 1;
    return `${base}:${index}`;
  }

  #completeOpenItems(thread: ZCodeThread, turn: ZCodeTurn): void {
    for (const item of turn.items.values()) {
      if (item.type !== "agentMessage" && item.type !== "reasoning") continue;
      if (!item.id || turn.completedItems.has(item.id)) continue;
      turn.completedItems.add(item.id);
      this.#notify(thread, "item/completed", {
        turnId: turn.id,
        item: item.type === "reasoning" ? { ...item, summary: [item.text ?? ""] } : { ...item },
      });
    }
  }

  #finishTurn(thread: ZCodeThread, status: string, failure?: string): void {
    const turn = thread.turn;
    if (!turn) return;
    this.#completeOpenItems(thread, turn);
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

  #refreshContextUsage(thread: ZCodeThread): void {
    void this.#call("session/read", { sessionId: thread.id }, 15_000)
      .then((result) => {
        if (thread.closed) return;
        const snapshot = getObject(result, "snapshot") ?? (isRecord(result) ? result : null);
        const contextUsage = getObject(getObject(snapshot, "runtime"), "contextUsage");
        const used = getNumber(contextUsage, "used");
        const size = getNumber(contextUsage, "size");
        if (used === null || size === null || size <= 0) return;
        this.#notify(thread, "thread/tokenUsage/updated", {
          tokenUsage: { last: { totalTokens: used }, modelContextWindow: size, estimated: false },
        });
      })
      .catch(() => undefined);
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
    for (const waiter of this.#compactWaiters.values()) Effect.runFork(Deferred.succeed(waiter.deferred, false));
    this.#compactWaiters.clear();
    for (const thread of this.#threads.values()) {
      if (thread.turn) this.#finishTurn(thread, "failed", error.message);
    }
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

function zcodeProfileEnvironment(env: NodeJS.ProcessEnv, home: string, state: string): NodeJS.ProcessEnv {
  const credentialFile = zcodeCredentialsPath(env);
  if (!credentialFile) throw new Error("ZCODE_CREDENTIALS_FILE must be an absolute file path.");
  const defaultSecret = join(dirname(credentialFile), "credential-secret");
  const secretFile = env.ZCODE_CREDENTIAL_SECRET_FILE || (existsSync(defaultSecret) ? defaultSecret : undefined);
  const providerFile =
    env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE || join(zcodeDataDirectory(env), "v2", "provider_config.json");
  return {
    HOME: home,
    USERPROFILE: home,
    TMPDIR: home,
    ZCODE_DATA_BASE_DIR: home,
    ZCODE_CLI_CREDENTIALS_FILE: credentialFile,
    ...(secretFile && !env.ZCODE_CREDENTIAL_SECRET ? { ZCODE_CREDENTIAL_SECRET_FILE: resolve(secretFile) } : {}),
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: resolve(providerFile),
    ZCODE_SESSION_DB_PATH: join(state, "sessions.sqlite"),
  };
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
  if (entry.thoughtLevels[effort]) return entry.thoughtLevels[effort];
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

function zcodeActiveCompactTurn(snapshot: unknown): string | null {
  const runtime = getObject(snapshot, "runtime");
  return getString(runtime, "activeTurnKind") === "compact" ? getString(runtime, "activeTurnId") : null;
}

function zcodeCatalog(model: DynamicRecord | null): { models: ZCodeModel[]; providers: Map<string, string> } {
  const models: ZCodeModel[] = [];
  const providers = new Map<string, string>();
  const seen = new Set<string>();
  const current = getObject(model, "current");
  const currentProvider = getString(current, "providerId");
  const items = getArray(model, "available");
  const preferred = (item: unknown) => getString(getObject(item, "ref"), "providerId") === currentProvider;
  for (const item of [...items.filter(preferred), ...items.filter((entry) => !preferred(entry))]) {
    if (!isRecord(item) || getString(item, "disabledReason") !== null) continue;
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
    const inputFormat = getObject(getObject(item, "properties"), "inputFormat");
    const explicitImageSupport = typeof inputFormat?.supportsImage === "boolean";
    const supportsImage = inputFormat?.supportsImage === true;
    const inputs = explicitImageSupport
      ? supportsImage
        ? (known?.inputs ?? (["image"] as const))
        : known?.inputs?.filter((input) => input !== "image")
      : known?.inputs;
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
