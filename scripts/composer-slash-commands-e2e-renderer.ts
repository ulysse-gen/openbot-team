import type { DraftAttachment } from "@openbot/contracts/ipc";
import type { SlashCommand, SlashCommandRegistry } from "@openbot/contracts/slash-commands";
import { currentText } from "@openbot/ui/text";
import { flush } from "solid-js";
import { createChatSlashCommands } from "../apps/mobile/src/features/chat/model/slash-commands";
import { dictatedOriginAfterWrite } from "../apps/mobile/src/features/chat/model/voice-dictation";
import {
  createSlashAutoConfirmWriter,
  readSlashAutoConfirmPreference,
  type SlashAutoConfirmPreference,
  shouldShowSlashAutoConfirmSaveFailureNotice,
} from "../apps/mobile/src/shared/lib/slash-auto-confirm-preference-writer";
import { EMPTY_DRAFT } from "../src/renderer/src/features/conversation/composer-draft";
import { composerDraftKey } from "../src/renderer/src/features/conversation/conversation-keys";
import type {
  ComposerDraft,
  ConversationProps,
  ConversationTarget,
} from "../src/renderer/src/features/conversation/conversation-types";
import { createAgentChatSlashCommands } from "../src/renderer/src/features/conversation/slash-commands";
import { createComposerActions } from "../src/renderer/src/features/conversation/stores/composer-actions";
import { createComposerStore } from "../src/renderer/src/features/conversation/stores/composer-store";
import { createDictatedDraftTracker } from "../src/renderer/src/features/conversation/stores/dictated-drafts";
import type { PendingSendStore } from "../src/renderer/src/features/conversation/stores/pending-send-store";
import {
  STORY_AGENT_STATUS,
  STORY_AGENTS,
  STORY_MODELS,
  STORY_PRESENCE,
  STORY_SERVERS,
} from "../src/renderer/src/preview/fixtures";
import {
  createSlashCommandAutoConfirmPreference,
  readSlashCommandAutoConfirm,
  retrySlashCommandAutoConfirm,
  type SlashCommandAutoConfirmState,
  setSlashCommandAutoConfirm,
  useSlashCommandAutoConfirm,
  useSlashCommandAutoConfirmStatus,
} from "../src/renderer/src/slash-command-confirmation-preference";
import { runPickerChecks, runSubmitPathChecks } from "./composer-slash-commands-e2e-picker";

const { t, errorMessage } = currentText();
const target: ConversationTarget = { agentId: STORY_AGENTS[0]?.id ?? "chief", serverId: "local" };

interface CaseSetup {
  registry?: SlashCommandRegistry<ConversationTarget>;
  text: string;
  attachments?: DraftAttachment[];
  replyToMessageId?: string | null;
  voice?: { recordingDraftId: string | undefined; onFailed: () => void };
  dictated?: boolean;
  held?: boolean;
  promptAnswer?: boolean;
  dictatedDraftText?: string;
}

interface CaseResult {
  name: string;
  passed: boolean;
  failures: string[];
  submitted: boolean | undefined;
  deliveredTexts: string[];
  commandRuns: number;
  composerErrors: string[];
  draftCleared: boolean;
}

interface Harness {
  registry: SlashCommandRegistry<ConversationTarget>;
  draft: ComposerDraft;
  voice: { recordingDraftId: string | undefined; onFailed: () => void } | undefined;
  dictated: boolean;
  held: boolean;
  promptAnswer: boolean;
  dictatedDraftText: string | undefined;
  deliveries: Array<{ target: ConversationTarget; text: string }>;
  commandRuns: number;
  composerErrors: string[];
  clearedDrafts: ComposerDraft[];
  resume: (() => void) | undefined;
  promptTexts: string[];
}

const harness: Harness = {
  registry: [],
  draft: EMPTY_DRAFT,
  voice: undefined,
  dictated: false,
  held: false,
  promptAnswer: false,
  dictatedDraftText: undefined,
  deliveries: [],
  commandRuns: 0,
  composerErrors: [],
  clearedDrafts: [],
  resume: undefined,
  promptTexts: [],
};

const sentBodies: string[] = [];

const props: ConversationProps = {
  agentStatus: STORY_AGENT_STATUS,
  agent: STORY_AGENTS[0],
  agents: STORY_AGENTS,
  modelOptions: STORY_MODELS,
  messages: [],
  unreadCount: 0,
  firstUnreadMessageId: null,
  loaded: true,
  activeTurnId: null,
  globalOverlayOpen: false,
  settingsRequest: null,
  messageFocusRequest: null,
  queue: undefined,
  browserTabs: [],
  activeBrowserTabId: null,
  browserVisibilitySuspended: false,
  browserControlState: { sessions: [] },
  server: STORY_SERVERS[0],
  presence: STORY_PRESENCE,
  currentUserEmail: "person@example.com",
  isOwnSender: (senderId) => senderId === "member-self",
  remoteDesktopSessionActive: false,
  remoteDesktopVisible: false,
  prompt: undefined,
  approval: undefined,
  browserTakeover: undefined,
  onUpdateAgent: async () => undefined,
  onSetAgentAvatar: async () => undefined,
  onSendMessage: async (body) => {
    sentBodies.push(body);
    return { messageId: `composer-slash-e2e-${sentBodies.length}` };
  },
  onMarkRead: async () => undefined,
  onTypingChange: () => {},
  onRespondToApproval: async () => true,
  onRespondToBrowserTakeover: async () => true,
  onSteerQueuedMessage: () => {},
  onUpdateQueuedMessage: async () => true,
  onReorderQueue: () => {},
  onActivateBrowserTab: () => {},
  onCloseBrowserTab: async () => undefined,
  onOpenRemoteDesktop: async () => undefined,
  onStop: () => {},
  onSelectAgent: () => {},
  onAnswerPrompt: async () => true,
  onCancelQueuedMessage: () => {},
};

const pendingSends: PendingSendStore = {
  list: () => [],
  unsentTexts: () => ({}),
  add: (deliverTarget, input) => {
    harness.deliveries.push({ target: deliverTarget, text: input.text });
  },
  retry: () => {},
  confirm: () => {},
  remove: () => undefined,
  settle: () => {},
};

const actions = createComposerActions({
  props,
  agentReady: () => true,
  attachmentBusy: () => false,
  uploadFailed: () => false,
  syncAttachmentImports: () => {},
  setPastePreviews: () => {},
  attachmentImports: new Map(),
  drafts: () => ({ [composerDraftKey(target)]: harness.draft }),
  setDrafts: (update) => {
    const key = composerDraftKey(target);
    const next = update({ [key]: harness.draft });
    harness.draft = next[key] ?? harness.draft;
    harness.clearedDrafts.push(harness.draft);
  },
  editingAgentId: () => null,
  setEditingAgentId: () => {},
  editingServerId: () => null,
  setEditingServerId: () => {},
  editingEditId: () => null,
  setEditingEditId: () => {},
  editingDeliveryId: () => null,
  setEditingDeliveryId: () => {},
  editingDraftBackup: () => null,
  setEditingDraftBackup: () => {},
  editingOriginalAttachmentIds: () => [],
  setEditingOriginalAttachmentIds: () => {},
  editingPendingSave: () => null,
  setEditingPendingSave: () => {},
  submitting: () => false,
  setSubmitting: () => {},
  voicePhase: () => "idle",
  voiceThreadKey: () => undefined,
  setComposerError: (error) => {
    if (error !== null) harness.composerErrors.push(error);
  },
  setComposerFocusRequest: () => {},
  setShowComposerActions: () => {},
  orderedQueuedDeliveries: () => [],
  presentedQueueDeliveries: () => [],
  typing: { idleTimer: undefined, agentId: null },
  voice: { agentId: undefined, serverId: undefined, submitRequest: undefined },
  stopComposerTyping: () => {},
  stopVoiceRecording: () => {},
  currentTarget: () => target,
  currentDraft: () => harness.draft,
  currentEditingDeliveryId: () => null,
  clearConversationError: () => {},
  clearSubmittedDraft: (clearTarget, submitted) => {
    harness.clearedDrafts.push(submitted);
    void clearTarget;
  },
  setConversationError: () => {},
  followSentMessage: () => {},
  pendingSends,
  attachmentPicker: () => undefined,
  persistQueueEdit: false,
  promptComposerAnswer: () =>
    harness.promptAnswer
      ? {
          available: () => true,
          answer: (text: string) => {
            harness.promptTexts.push(text);
            return true;
          },
          step: () => ({ current: 1, total: 1 }),
        }
      : undefined,
  holdForUnsavedKey: (resume) => {
    if (!harness.held) return false;
    harness.resume = resume;
    return true;
  },
  slashCommands: () => harness.registry,
  dictatedDraftText: (dispatchTarget) =>
    dispatchTarget.agentId === target.agentId && dispatchTarget.serverId === target.serverId
      ? harness.dictatedDraftText
      : undefined,
});

function fileAttachment(): DraftAttachment {
  return {
    id: "composer-slash-e2e-attachment",
    name: "notes.txt",
    size: 128,
    kind: "file",
    mimeType: "text/plain",
    previewKind: "text",
    previewUrl: null,
  };
}

async function runCase(name: string, setup: CaseSetup): Promise<CaseResult> {
  harness.registry = setup.registry ?? [];
  harness.draft = {
    text: setup.text,
    attachments: setup.attachments ?? [],
    replyToMessageId: setup.replyToMessageId ?? null,
  };
  harness.voice = setup.voice;
  harness.dictated = setup.dictated ?? false;
  harness.held = setup.held ?? false;
  harness.promptAnswer = setup.promptAnswer ?? false;
  harness.dictatedDraftText = setup.dictatedDraftText;
  harness.deliveries = [];
  harness.commandRuns = 0;
  harness.composerErrors = [];
  harness.clearedDrafts = [];
  harness.resume = undefined;
  harness.promptTexts = [];

  const submitted = await actions.submitMessage(
    setup.held || setup.promptAnswer ? undefined : harness.draft,
    target,
    undefined,
    setup.voice,
    false,
    setup.held ? false : undefined,
    harness.dictated,
  );

  return {
    name,
    passed: false,
    failures: [],
    submitted,
    deliveredTexts: harness.deliveries.map((delivery) => delivery.text),
    commandRuns: harness.commandRuns,
    composerErrors: [...harness.composerErrors],
    draftCleared: harness.draft.text === EMPTY_DRAFT.text && harness.draft.attachments.length === 0,
  };
}

function check(result: CaseResult, label: string, condition: boolean): void {
  if (!condition) result.failures.push(label);
}

function finishingCommand(name: string, outcome: "run" | "throw"): SlashCommand<ConversationTarget> {
  return {
    name,
    run: (context) => {
      harness.commandRuns += 1;
      if (context.target.agentId !== target.agentId || context.target.serverId !== target.serverId) {
        throw new Error(`unexpected dispatch target ${JSON.stringify(context.target)}`);
      }
      if (outcome === "throw") throw new Error("exploded on purpose");
      return true;
    },
  };
}

const results: CaseResult[] = [];

const ordinary = await runCase("emptyRegistryOrdinarySend", {
  registry: [],
  text: "Please summarize the attached log",
});
check(ordinary, "ordinary text submits", ordinary.submitted === true);
check(ordinary, "exactly one delivery", ordinary.deliveredTexts.length === 1);
check(ordinary, "delivery keeps the typed text", ordinary.deliveredTexts[0] === "Please summarize the attached log");
check(ordinary, "no composer error", ordinary.composerErrors.length === 0);
results.push(ordinary);

const failing = await runCase("registeredFailureNeverDelivers", {
  registry: [finishingCommand("boom", "throw")],
  text: "/boom",
});
check(failing, "submit reports failure", failing.submitted === false);
check(failing, "nothing reaches delivery", failing.deliveredTexts.length === 0);
check(failing, "the handler ran once", failing.commandRuns === 1);
check(
  failing,
  "the command error is preserved",
  failing.composerErrors.length === 1 &&
    failing.composerErrors[0] === errorMessage(new Error("exploded on purpose"), t("composer.error.commandFailed")),
);
results.push(failing);

const succeeding = await runCase("registeredSuccessNeverDelivers", {
  registry: [finishingCommand("ok", "run")],
  text: "/ok",
});
check(succeeding, "submit reports success", succeeding.submitted === true);
check(succeeding, "nothing reaches delivery", succeeding.deliveredTexts.length === 0);
check(succeeding, "the handler ran once", succeeding.commandRuns === 1);
check(succeeding, "no composer error", succeeding.composerErrors.length === 0);
results.push(succeeding);

function checkRefused(result: CaseResult): void {
  check(result, "submit reports refusal", result.submitted === false);
  check(result, "nothing reaches delivery", result.deliveredTexts.length === 0);
  check(result, "the handler never runs", result.commandRuns === 0);
  check(result, "the draft is kept", !result.draftCleared);
}

const voiceCase = await runCase("voiceSubmissionNeverRunsOrSends", {
  registry: [finishingCommand("ok", "run")],
  text: "/ok",
  voice: { recordingDraftId: undefined, onFailed: () => {} },
});
checkRefused(voiceCase);
results.push(voiceCase);

const dictated = await runCase("dictatedSubmissionNeverRunsOrSends", {
  registry: [finishingCommand("ok", "run")],
  text: "/ok",
  dictated: true,
});
checkRefused(dictated);
results.push(dictated);

const dictatedOrigin = await runCase("dictatedDraftOriginNeverRunsOrSends", {
  registry: [finishingCommand("ok", "run")],
  text: "/ok",
  dictatedDraftText: "/ok",
});
checkRefused(dictatedOrigin);
results.push(dictatedOrigin);

const replacedDraft = await runCase("replacedDraftEligibleForDispatch", {
  registry: [finishingCommand("boom", "throw")],
  text: "/boom",
  dictatedDraftText: "/older dictated text",
});
check(replacedDraft, "a replaced ordinary draft dispatches", replacedDraft.submitted === false);
check(replacedDraft, "the handler runs once", replacedDraft.commandRuns === 1);
check(replacedDraft, "nothing reaches delivery", replacedDraft.deliveredTexts.length === 0);
results.push(replacedDraft);

const held = await runCase("heldDictatedResumeStaysDictated", {
  registry: [finishingCommand("ok", "run")],
  text: "spoken words",
  dictated: true,
  held: true,
});
check(held, "the held send reports held", held.submitted === false);
check(held, "the resume callback was captured", typeof harness.resume === "function");
if (typeof harness.resume === "function") harness.resume();
await Promise.resolve();
await Promise.resolve();
check(held, "the resumed send delivered once", harness.deliveries.length === 1);
check(held, "the resumed send delivers dictated text", harness.deliveries[0]?.text === "spoken words");
results.push(held);

const prompt = await runCase("slashNeverAnswersPrompt", {
  registry: [finishingCommand("ok", "run")],
  text: "/nope",
  promptAnswer: true,
});
checkRefused(prompt);
check(prompt, "the prompt received nothing", harness.promptTexts.length === 0);
results.push(prompt);

const reply = await runCase("replyBlocksCommandAndIsKept", {
  registry: [finishingCommand("ok", "run")],
  text: "/ok",
  replyToMessageId: "message-1",
});
checkRefused(reply);
check(reply, "the reply is kept", harness.draft.replyToMessageId === "message-1");
results.push(reply);

const attached = await runCase("attachmentBlocksCommandAndIsKept", {
  registry: [finishingCommand("ok", "run")],
  text: "/ok",
  attachments: [fileAttachment()],
});
checkRefused(attached);
check(attached, "the attachment is kept", harness.draft.attachments.length === 1);
results.push(attached);

for (const [name, text] of [
  ["bareSlashNeverSends", "/"],
  ["unknownCommandNeverSends", "/zzz"],
  ["commandWithArgumentsNeverSends", "/ok later"],
  ["leadingWhitespaceUnknownNeverSends", "  \n/o"],
  ["multilineSlashNeverSends", "/ok\nmore"],
  ["upperCaseNeverSends", "/OK"],
] as const) {
  const refused = await runCase(name, { registry: [finishingCommand("ok", "run")], text });
  checkRefused(refused);
  results.push(refused);
}

const noRegistry = await runCase("emptyRegistryNeverSendsSlash", { registry: [], text: "/ok" });
checkRefused(noRegistry);
results.push(noRegistry);

const unavailable = await runCase("unavailableCommandKeepsDraft", {
  registry: [{ name: "ok", run: () => false }],
  text: "/ok",
});
checkRefused(unavailable);
results.push(unavailable);

const padded = await runCase("paddedCommandRuns", { registry: [finishingCommand("ok", "run")], text: "  /ok " });
check(padded, "the command runs", padded.commandRuns === 1);
check(padded, "nothing reaches delivery", padded.deliveredTexts.length === 0);
check(padded, "the draft clears", padded.draftCleared);
results.push(padded);

const interior = await runCase("interiorSlashSends", {
  registry: [finishingCommand("ok", "run")],
  text: "read /ok and and/or",
});
check(interior, "interior slash submits", interior.submitted === true);
check(interior, "interior slash reaches delivery", interior.deliveredTexts[0] === "read /ok and and/or");
check(interior, "the handler never runs", interior.commandRuns === 0);
results.push(interior);

const compactGuardCalls: string[] = [];
let releaseCompact: (() => void) | undefined;
const compactGuardCommands = createAgentChatSlashCommands({
  activeTarget: () => ({ agentId: "chief", serverId: "local" }),
  deleteHistory: () => undefined,
  startNewChat: () => undefined,
  working: () => false,
  compacting: () => false,
  compactEligible: () => true,
  autoConfirm: () => false,
  requestDialog: () => {},
  compact: () => async () => {
    compactGuardCalls.push("slow");
    await new Promise<void>((resolve) => {
      releaseCompact = resolve;
    });
  },
});
const slowCompact = compactGuardCommands.find((command) => command.name === "compact");
if (!slowCompact) throw new Error("the desktop registry must ship the compact command");
slowCompact.run({ target: { agentId: "chief", serverId: "local" } });
slowCompact.run({ target: { agentId: "chief", serverId: "local" } });
const duplicateBlocked = compactGuardCalls.length === 1;
releaseCompact?.();
await new Promise<void>((resolve) => {
  setTimeout(resolve, 0);
});
slowCompact.run({ target: { agentId: "chief", serverId: "local" } });
const releasedOnSuccess = compactGuardCalls.length === 2;

const compactFailureCalls: string[] = [];
const compactFailureCommands = createAgentChatSlashCommands({
  activeTarget: () => ({ agentId: "chief", serverId: "local" }),
  deleteHistory: () => undefined,
  startNewChat: () => undefined,
  working: () => false,
  compacting: () => false,
  compactEligible: () => true,
  autoConfirm: () => false,
  requestDialog: () => {},
  compact: () => async () => {
    compactFailureCalls.push("failing");
    throw new Error("compact refused");
  },
});
const failingCompact = compactFailureCommands.find((command) => command.name === "compact");
if (!failingCompact) throw new Error("the failing registry must ship the compact command");
failingCompact.run({ target: { agentId: "chief", serverId: "local" } });
await new Promise<void>((resolve) => {
  setTimeout(resolve, 0);
});
failingCompact.run({ target: { agentId: "chief", serverId: "local" } });
const releasedOnFailure = compactFailureCalls.length === 2;

const compactGuard = {
  duplicateBlocked,
  releasedOnSuccess,
  releasedOnFailure,
  passed: duplicateBlocked && releasedOnSuccess && releasedOnFailure,
};

const lifecycleDrafts: Record<string, ComposerDraft> = {};
const lifecycleTracker = createDictatedDraftTracker((update) => {
  const next = update({ ...lifecycleDrafts });
  for (const key of Object.keys(lifecycleDrafts)) {
    if (!(key in next)) delete lifecycleDrafts[key];
  }
  Object.assign(lifecycleDrafts, next);
});
const lifecycleComposer = createComposerStore({
  props,
  drafts: () => lifecycleDrafts,
  setDrafts: lifecycleTracker.setDrafts,
  conversationErrors: () => ({}),
  setConversationErrors: () => {},
  composerErrors: () => ({}),
  setComposerErrors: () => {},
  editingAgentId: () => null,
  editingServerId: () => null,
  editingDeliveryId: () => null,
  editingPendingSave: () => null,
  pastePreviews: () => [],
  seenMessageIds: new Set<string>(),
});
const lifecycleDeliveries: Array<{ target: ConversationTarget; text: string }> = [];
let lifecycleCommandRuns = 0;
let lifecyclePending: Promise<boolean> | undefined;
const lifecycleRegistry: SlashCommandRegistry<ConversationTarget> = [
  {
    name: "clear",
    run: () => {
      lifecycleCommandRuns += 1;
      return lifecyclePending ?? true;
    },
  },
];
const lifecycleActions = createComposerActions({
  props,
  agentReady: () => true,
  attachmentBusy: () => false,
  uploadFailed: () => false,
  syncAttachmentImports: () => {},
  setPastePreviews: () => {},
  attachmentImports: new Map(),
  drafts: () => lifecycleDrafts,
  setDrafts: lifecycleTracker.setDrafts,
  dictatedDraftText: lifecycleTracker.textAt,
  editingAgentId: () => null,
  setEditingAgentId: () => {},
  editingServerId: () => null,
  setEditingServerId: () => {},
  editingEditId: () => null,
  setEditingEditId: () => {},
  editingDeliveryId: () => null,
  setEditingDeliveryId: () => {},
  editingDraftBackup: () => null,
  setEditingDraftBackup: () => {},
  editingOriginalAttachmentIds: () => [],
  setEditingOriginalAttachmentIds: () => {},
  editingPendingSave: () => null,
  setEditingPendingSave: () => {},
  submitting: () => false,
  setSubmitting: () => {},
  voicePhase: () => "idle",
  voiceThreadKey: () => undefined,
  setComposerError: () => {},
  setComposerFocusRequest: () => {},
  setShowComposerActions: () => {},
  orderedQueuedDeliveries: () => [],
  presentedQueueDeliveries: () => [],
  typing: { idleTimer: undefined, agentId: null },
  voice: { agentId: undefined, serverId: undefined, submitRequest: undefined },
  stopComposerTyping: () => {},
  stopVoiceRecording: () => {},
  currentTarget: () => target,
  currentDraft: () => lifecycleDrafts[composerDraftKey(target)] ?? EMPTY_DRAFT,
  currentEditingDeliveryId: () => null,
  clearConversationError: () => {},
  clearSubmittedDraft: lifecycleComposer.clearSubmittedDraft,
  setConversationError: () => {},
  followSentMessage: () => {},
  pendingSends: {
    list: () => [],
    unsentTexts: () => ({}),
    add: (deliverTarget, input) => {
      lifecycleDeliveries.push({ target: deliverTarget, text: input.text });
    },
    retry: () => {},
    confirm: () => {},
    remove: () => undefined,
    settle: () => {},
  },
  attachmentPicker: () => undefined,
  persistQueueEdit: false,
  promptComposerAnswer: () => undefined,
  holdForUnsavedKey: () => false,
  slashCommands: () => lifecycleRegistry,
});

lifecycleTracker.setDrafts((current) => ({
  ...current,
  [composerDraftKey(target)]: { text: "/clear", attachments: [], replyToMessageId: null },
}));
lifecycleTracker.note(target, "/clear");
await lifecycleActions.submitMessage(undefined, target);
const originBlocked =
  lifecycleDeliveries.length === 0 &&
  lifecycleCommandRuns === 0 &&
  lifecycleDrafts[composerDraftKey(target)]?.text === "/clear";
lifecycleComposer.updateCurrentDraft({ text: "" });
lifecycleComposer.updateCurrentDraft({ text: "/clear" });
await lifecycleActions.submitMessage(undefined, target);
const typedAgainDispatches = lifecycleCommandRuns === 1 && lifecycleDeliveries.length === 0;
let finishPending: (accepted: boolean) => void = () => {};
lifecyclePending = new Promise<boolean>((resolve) => {
  finishPending = resolve;
});
lifecycleComposer.updateCurrentDraft({ text: "/clear" });
const pendingSubmission = lifecycleActions.submitMessage(undefined, target);
lifecycleComposer.updateCurrentDraft({ attachments: [fileAttachment()], replyToMessageId: "later-reply" });
finishPending(true);
await pendingSubmission;
const pendingPreservesNewContent =
  lifecycleDrafts[composerDraftKey(target)]?.attachments.length === 1 &&
  lifecycleDrafts[composerDraftKey(target)]?.replyToMessageId === "later-reply";
const lifecycle = {
  originBlocked,
  typedAgainDispatches,
  pendingPreservesNewContent,
  passed: originBlocked && typedAgainDispatches && pendingPreservesNewContent,
};

const buildAutoConfirmCommands = (options: {
  autoConfirm: () => boolean;
  deleteHistory: () => Promise<void>;
  startNewChat: () => Promise<void>;
  working: () => boolean;
}): SlashCommandRegistry<ConversationTarget> =>
  createAgentChatSlashCommands({
    activeTarget: () => ({ agentId: "chief", serverId: "local" }),
    deleteHistory: () => options.deleteHistory,
    startNewChat: () => options.startNewChat,
    compact: () => undefined,
    working: options.working,
    compacting: () => false,
    compactEligible: () => true,
    autoConfirm: options.autoConfirm,
    requestDialog: (kind) => autoConfirmDialogs.push(kind),
  });

const autoConfirmDialogs: string[] = [];
const autoConfirmedActions: string[] = [];
let autoConfirmValue = false;
const toggleable = buildAutoConfirmCommands({
  autoConfirm: () => autoConfirmValue,
  deleteHistory: async () => {
    autoConfirmedActions.push("clear");
  },
  startNewChat: async () => {
    autoConfirmedActions.push("newchat");
  },
  working: () => false,
});
const runCommand = (
  registry: SlashCommandRegistry<ConversationTarget>,
  name: string,
  commandTarget: ConversationTarget = { agentId: "chief", serverId: "local" },
): void => {
  const command = registry.find((item) => item.name === name);
  if (!command) throw new Error(`missing command ${name}`);
  command.run({ target: commandTarget });
};
runCommand(toggleable, "clear");
runCommand(toggleable, "newchat");
const defaultOffUsesDialogs = autoConfirmDialogs.length === 2 && autoConfirmedActions.length === 0;
autoConfirmValue = true;
runCommand(toggleable, "clear");
runCommand(toggleable, "newchat");
const onRunsDirectly = autoConfirmedActions.join(",") === "clear,newchat" && autoConfirmDialogs.length === 2;
autoConfirmValue = false;
runCommand(toggleable, "clear");
const roundTripRestoresConfirmation = autoConfirmDialogs.length === 3 && autoConfirmedActions.length === 2;

const busyActions: string[] = [];
const busyDialogs: string[] = [];
const busyCommands = buildAutoConfirmCommands({
  autoConfirm: () => true,
  deleteHistory: async () => {
    busyActions.push("clear");
  },
  startNewChat: async () => {
    busyActions.push("newchat");
  },
  working: () => true,
});
runCommand(busyCommands, "clear");
runCommand(busyCommands, "newchat");
const busyGateHolds = busyActions.length === 0 && busyDialogs.length === 0;

const offTargetActions: string[] = [];
const offTargetDialogs: string[] = [];
const offTargetCommands = buildAutoConfirmCommands({
  autoConfirm: () => true,
  deleteHistory: async () => {
    offTargetActions.push("clear");
  },
  startNewChat: async () => {
    offTargetActions.push("newchat");
  },
  working: () => false,
});
runCommand(offTargetCommands, "clear", { agentId: "other", serverId: "local" });
const offTargetBlocked = offTargetActions.length === 0 && offTargetDialogs.length === 0;

const failingCalls: string[] = [];
const failingDialogs: string[] = [];
const failingCommands = buildAutoConfirmCommands({
  autoConfirm: () => true,
  deleteHistory: async () => {
    failingCalls.push("clear");
    throw new Error("delete failed");
  },
  startNewChat: async () => {
    failingCalls.push("newchat");
  },
  working: () => false,
});
runCommand(failingCommands, "clear");
await new Promise<void>((resolve) => {
  setTimeout(resolve, 0);
});
runCommand(failingCommands, "clear");
await new Promise<void>((resolve) => {
  setTimeout(resolve, 0);
});
const failureStaysLocalAndRecoverable = failingCalls.length === 2 && failingDialogs.length === 0;

const duplicateCalls: string[] = [];
let releaseAutoClear: (() => void) | undefined;
const duplicateCommands = buildAutoConfirmCommands({
  autoConfirm: () => true,
  deleteHistory: async () => {
    duplicateCalls.push("clear");
    await new Promise<void>((resolve) => {
      releaseAutoClear = resolve;
    });
  },
  startNewChat: async () => {
    duplicateCalls.push("newchat");
  },
  working: () => false,
});
runCommand(duplicateCommands, "clear");
runCommand(duplicateCommands, "clear");
const duplicateAutoBlocked = duplicateCalls.length === 1;
releaseAutoClear?.();
await new Promise<void>((resolve) => {
  setTimeout(resolve, 0);
});
runCommand(duplicateCommands, "clear");
const duplicateAutoReleased = duplicateCalls.length === 2;

const mobileAutoRuns: string[] = [];
const mobileAutoConfirms: string[] = [];
const mobileAutoUnavailable: string[] = [];
const autoOnMobileCommands = createChatSlashCommands({
  target: { serverId: "local", agentId: "chief" },
  canDeleteHistory: () => true,
  canNewChat: () => true,
  canCompact: () => true,
  autoConfirm: () => true,
  deleteHistory: async () => {
    mobileAutoRuns.push("deleteHistory");
  },
  newChat: async () => {
    mobileAutoRuns.push("newChat");
  },
  confirmDeleteHistory: () => mobileAutoConfirms.push("deleteHistory"),
  confirmNewChat: () => mobileAutoConfirms.push("newChat"),
  requestCompact: () => mobileAutoRuns.push("compact"),
  unavailable: () => mobileAutoUnavailable.push("x"),
});
runCommand(autoOnMobileCommands, "clear");
runCommand(autoOnMobileCommands, "newchat");
const mobileOnRunsDirectly = mobileAutoRuns.join(",") === "deleteHistory,newChat" && mobileAutoConfirms.length === 0;
const autoOffMobileCommands = createChatSlashCommands({
  target: { serverId: "local", agentId: "chief" },
  canDeleteHistory: () => true,
  canNewChat: () => true,
  canCompact: () => true,
  autoConfirm: () => false,
  deleteHistory: async () => {
    mobileAutoRuns.push("deleteHistory");
  },
  newChat: async () => {
    mobileAutoRuns.push("newChat");
  },
  confirmDeleteHistory: () => mobileAutoConfirms.push("deleteHistory"),
  confirmNewChat: () => mobileAutoConfirms.push("newChat"),
  requestCompact: () => mobileAutoRuns.push("compact"),
  unavailable: () => mobileAutoUnavailable.push("x"),
});
runCommand(autoOffMobileCommands, "clear");
runCommand(autoOffMobileCommands, "newchat");
const mobileOffConfirms = mobileAutoConfirms.join(",") === "deleteHistory,newChat" && mobileAutoRuns.length === 2;
const gatedMobileCommands = createChatSlashCommands({
  target: { serverId: "local", agentId: "chief" },
  canDeleteHistory: () => false,
  canNewChat: () => false,
  canCompact: () => true,
  autoConfirm: () => true,
  deleteHistory: async () => {
    mobileAutoRuns.push("deleteHistory");
  },
  newChat: async () => {
    mobileAutoRuns.push("newChat");
  },
  confirmDeleteHistory: () => mobileAutoConfirms.push("deleteHistory"),
  confirmNewChat: () => mobileAutoConfirms.push("newChat"),
  requestCompact: () => mobileAutoRuns.push("compact"),
  unavailable: () => mobileAutoUnavailable.push("x"),
});
runCommand(gatedMobileCommands, "clear");
runCommand(gatedMobileCommands, "newchat");
const mobileGatesHold = mobileAutoRuns.length === 2 && mobileAutoUnavailable.length === 2;

const autoConfirm = {
  defaultOffUsesDialogs,
  onRunsDirectly,
  roundTripRestoresConfirmation,
  busyGateHolds,
  offTargetBlocked,
  failureStaysLocalAndRecoverable,
  duplicateAutoBlocked,
  duplicateAutoReleased,
  mobileOnRunsDirectly,
  mobileOffConfirms,
  mobileGatesHold,
  passed:
    defaultOffUsesDialogs &&
    onRunsDirectly &&
    roundTripRestoresConfirmation &&
    busyGateHolds &&
    offTargetBlocked &&
    failureStaysLocalAndRecoverable &&
    duplicateAutoBlocked &&
    duplicateAutoReleased &&
    mobileOnRunsDirectly &&
    mobileOffConfirms &&
    mobileGatesHold,
};

const desktopPreferenceValues = new Map<string, string>();
let desktopPublished: SlashCommandAutoConfirmState = {
  enabled: false,
  unsavedDisable: false,
  failedChoice: null,
  requestId: 0,
};
let failDesktopSet: string | null = null;
let failDesktopRemove = false;
const desktopPreference = createSlashCommandAutoConfirmPreference(
  {
    getItem: (key) => desktopPreferenceValues.get(key) ?? null,
    setItem: (key, value) => {
      if (failDesktopSet === value) throw new Error("desktop write failed");
      desktopPreferenceValues.set(key, value);
    },
    removeItem: (key) => {
      if (failDesktopRemove) throw new Error("desktop remove failed");
      desktopPreferenceValues.delete(key);
    },
  },
  (value) => {
    desktopPublished = value;
  },
);
const desktopDefaultOff = !desktopPreference.read();
const desktopInvalidReadDefaultsOff = !createSlashCommandAutoConfirmPreference(
  {
    getItem: () => {
      throw new Error("desktop read failed");
    },
    setItem: () => undefined,
    removeItem: () => undefined,
  },
  () => undefined,
).read();
failDesktopSet = "true";
const desktopFailedOptInStaysOff = !desktopPreference.set(true).saved && !desktopPublished.enabled;
failDesktopSet = null;
desktopPreferenceValues.set("openbot:slash-command-auto-confirm", "true");
desktopPreference.acceptExternal();
failDesktopSet = "false";
failDesktopRemove = true;
const desktopDisableFailure = desktopPreference.set(false);
const desktopFailedDisableShowsSafeWarning =
  !desktopDisableFailure.saved &&
  !desktopPublished.enabled &&
  desktopPublished.unsavedDisable &&
  desktopPreference.read();
const staleDesktopRetryId = desktopDisableFailure.requestId;
failDesktopRemove = false;
const desktopRetryDisable = desktopPreference.retry(staleDesktopRetryId);
const desktopRetryClearsWarningAndReloads =
  desktopRetryDisable.saved &&
  !desktopPublished.enabled &&
  !desktopPublished.unsavedDisable &&
  !desktopPreference.read();
desktopPreferenceValues.set("openbot:slash-command-auto-confirm", "true");
desktopPreference.acceptExternal();
failDesktopSet = "false";
failDesktopRemove = true;
const supersededDesktopFailure = desktopPreference.set(false);
failDesktopSet = null;
failDesktopRemove = false;
const newerDesktopChoiceSupersedesRetry =
  !supersededDesktopFailure.saved &&
  desktopPreference.set(true).saved &&
  desktopPreference.retry(supersededDesktopFailure.requestId).saved &&
  desktopPublished.enabled &&
  !desktopPublished.unsavedDisable;

const desktopSingleton = (() => {
  const singletonKey = "openbot:slash-command-auto-confirm";
  let failWrite: string | null = null;
  let failRemove = false;
  const realSetItem = Storage.prototype.setItem;
  const realRemoveItem = Storage.prototype.removeItem;
  Storage.prototype.setItem = function setItemWithFault(this: Storage, key: string, value: string) {
    if (key === singletonKey && failWrite === value) throw new Error("singleton write failed");
    realSetItem.call(this, key, value);
  };
  Storage.prototype.removeItem = function removeItemWithFault(this: Storage, key: string) {
    if (key === singletonKey && failRemove) throw new Error("singleton remove failed");
    realRemoveItem.call(this, key);
  };
  const stored = () => window.localStorage.getItem(singletonKey);
  const state = () => {
    flush();
    return useSlashCommandAutoConfirmStatus()();
  };
  const gate = () => {
    flush();
    return useSlashCommandAutoConfirm()();
  };
  const setFaults = (write: string | null, remove: boolean): void => {
    failWrite = write;
    failRemove = remove;
  };
  try {
    setSlashCommandAutoConfirm(false);
    const optIn = setSlashCommandAutoConfirm(true);
    const optInPersists = optIn.saved && state().enabled && stored() === "true" && readSlashCommandAutoConfirm();

    setFaults("false", true);
    const failedDisable = setSlashCommandAutoConfirm(false);
    const afterFailedDisable = state();
    const failedDisableEffectiveOff =
      optInPersists &&
      !failedDisable.saved &&
      afterFailedDisable.enabled === false &&
      afterFailedDisable.unsavedDisable &&
      afterFailedDisable.failedChoice === false &&
      gate() === false &&
      readSlashCommandAutoConfirm() === false &&
      stored() === "true";

    const stillFailing = retrySlashCommandAutoConfirm(afterFailedDisable.requestId);
    const retryKeepsWarningWhileFailing =
      !stillFailing.saved && state().enabled === false && state().unsavedDisable && stored() === "true";

    setFaults(null, false);
    const retried = retrySlashCommandAutoConfirm(state().requestId);
    const retryClearsWarning =
      retried.saved &&
      state().enabled === false &&
      !state().unsavedDisable &&
      stored() === "false" &&
      readSlashCommandAutoConfirm() === false;

    setSlashCommandAutoConfirm(true);
    setFaults("false", true);
    const staleFailure = setSlashCommandAutoConfirm(false);
    setFaults(null, false);
    const newerOn = setSlashCommandAutoConfirm(true);
    const staleRetry = retrySlashCommandAutoConfirm(staleFailure.requestId);
    const newerChoiceIgnoresStaleRetry =
      !staleFailure.saved &&
      newerOn.saved &&
      staleRetry.saved &&
      state().enabled &&
      !state().unsavedDisable &&
      stored() === "true" &&
      readSlashCommandAutoConfirm();

    setSlashCommandAutoConfirm(false);
    setFaults("true", false);
    const failedOptIn = setSlashCommandAutoConfirm(true);
    setFaults(null, false);
    const failedOptInStaysOff =
      !failedOptIn.saved &&
      state().enabled === false &&
      state().failedChoice === true &&
      stored() === "false" &&
      readSlashCommandAutoConfirm() === false;

    return {
      desktopSingletonOptInPersists: optInPersists,
      desktopSingletonFailedDisableEffectiveOff: failedDisableEffectiveOff,
      desktopSingletonRetryKeepsWarningWhileFailing: retryKeepsWarningWhileFailing,
      desktopSingletonRetryClearsWarning: retryClearsWarning,
      desktopSingletonNewerChoiceIgnoresStaleRetry: newerChoiceIgnoresStaleRetry,
      desktopSingletonFailedOptInStaysOff: failedOptInStaysOff,
    };
  } finally {
    Storage.prototype.setItem = realSetItem;
    Storage.prototype.removeItem = realRemoveItem;
    setFaults(null, false);
    window.localStorage.removeItem(singletonKey);
  }
})();

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const mobileStorageValues = new Map<string, string>();
const mobileDefaultOff =
  !readSlashAutoConfirmPreference(() => null) &&
  !readSlashAutoConfirmPreference(() => "invalid") &&
  !readSlashAutoConfirmPreference(() => {
    throw new Error("mobile read failed");
  });
let failMobileSet = false;
let failMobileRemove = false;
let mobilePublished: SlashAutoConfirmPreference = {
  enabled: false,
  pending: false,
  unsavedDisable: false,
  failedChoice: null,
  requestId: 0,
};
const mobileFailureWriter = createSlashAutoConfirmWriter(
  false,
  {
    getItem: () => mobileStorageValues.get("preference") ?? null,
    setItem: async (value) => {
      if (failMobileSet) throw new Error("mobile write failed");
      mobileStorageValues.set("preference", value);
    },
    removeItem: async () => {
      if (failMobileRemove) throw new Error("mobile remove failed");
      mobileStorageValues.delete("preference");
    },
  },
  (state) => {
    mobilePublished = state;
  },
);
failMobileSet = true;
const mobileFailedOptIn = await mobileFailureWriter.set(true);
const mobileFailedOptInStaysOff = !mobileFailedOptIn.saved && !mobilePublished.enabled;
mobileStorageValues.set("preference", JSON.stringify({ enabled: true }));
let failMobileDisableWrite = true;
const mobileDisableWriter = createSlashAutoConfirmWriter(
  true,
  {
    getItem: () => mobileStorageValues.get("preference") ?? null,
    setItem: async (value) => {
      if (failMobileDisableWrite && value.includes("false")) throw new Error("mobile write failed");
      mobileStorageValues.set("preference", value);
    },
    removeItem: async () => {
      if (failMobileRemove) throw new Error("mobile remove failed");
      mobileStorageValues.delete("preference");
    },
  },
  (state) => {
    mobilePublished = state;
  },
);
failMobileRemove = true;
const mobileDisableFailure = await mobileDisableWriter.set(false);
const mobileFailedDisableShowsSafeWarning =
  !mobileDisableFailure.saved &&
  !mobilePublished.enabled &&
  mobilePublished.unsavedDisable &&
  mobilePublished.failedChoice === false &&
  readSlashAutoConfirmPreference(() => mobileStorageValues.get("preference") ?? null);
const staleMobileRetryId = mobileDisableFailure.requestId;
failMobileRemove = false;
const mobileRetryDisable = await mobileDisableWriter.retry(staleMobileRetryId);
const mobileRetryClearsWarningAndReloads =
  mobileRetryDisable.saved &&
  !mobilePublished.enabled &&
  !mobilePublished.unsavedDisable &&
  !readSlashAutoConfirmPreference(() => mobileStorageValues.get("preference") ?? null);
mobileStorageValues.set("preference", JSON.stringify({ enabled: true }));
failMobileRemove = true;
const supersededMobileFailure = await mobileDisableWriter.set(false);
failMobileDisableWrite = false;
const newerMobileChoiceSupersedesRetry =
  (await mobileDisableWriter.set(true)).saved &&
  (await mobileDisableWriter.retry(supersededMobileFailure.requestId)).saved &&
  mobilePublished.enabled &&
  !mobilePublished.unsavedDisable;

async function checkMobileWriteRace(firstChoice: boolean, lastChoice: boolean, initial: boolean): Promise<boolean> {
  const writes: string[] = [];
  const gates = [deferred<void>(), deferred<void>()];
  const started = [deferred<void>(), deferred<void>()];
  let state: SlashAutoConfirmPreference = {
    enabled: initial,
    pending: false,
    unsavedDisable: false,
    failedChoice: null,
    requestId: 0,
  };
  const writer = createSlashAutoConfirmWriter(
    initial,
    {
      getItem: () => null,
      setItem: async (value) => {
        const index = writes.length;
        writes.push(value);
        started[index]?.resolve();
        await gates[index]?.promise;
      },
      removeItem: async () => undefined,
    },
    (next) => {
      state = next;
    },
  );
  const first = writer.set(firstChoice);
  await started[0]?.promise;
  const second = writer.set(lastChoice);
  gates[0]?.resolve();
  await started[1]?.promise;
  const staleResponseStayedSafe = !state.enabled && state.pending;
  gates[1]?.resolve();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  return (
    firstResult.saved &&
    secondResult.saved &&
    staleResponseStayedSafe &&
    writes.length === 2 &&
    state.enabled === lastChoice &&
    !state.pending
  );
}

const mobileOnThenOffLastChoiceWins = await checkMobileWriteRace(true, false, false);
const mobileOffThenOnLastChoiceWins = await checkMobileWriteRace(false, true, true);
const delayedMobileRemoval = deferred<void>();
const delayedMobileRemovalStarted = deferred<void>();
const delayedMobileValues = new Map<string, string>([["preference", JSON.stringify({ enabled: true })]]);
let delayedMobileState: SlashAutoConfirmPreference = {
  enabled: true,
  pending: false,
  unsavedDisable: false,
  failedChoice: null,
  requestId: 0,
};
const delayedMobileWriter = createSlashAutoConfirmWriter(
  true,
  {
    getItem: () => delayedMobileValues.get("preference") ?? null,
    setItem: async (value) => {
      if (value.includes("false")) throw new Error("mobile write failed");
      delayedMobileValues.set("preference", value);
    },
    removeItem: async () => {
      delayedMobileRemovalStarted.resolve();
      await delayedMobileRemoval.promise;
      throw new Error("mobile remove failed");
    },
  },
  (state) => {
    delayedMobileState = state;
  },
);
let delayedMobilePathname = "/settings";
const delayedDisable = delayedMobileWriter.set(false);
await delayedMobileRemovalStarted.promise;
delayedMobilePathname = "/chat/agent";
delayedMobileRemoval.reject(new Error("mobile remove failed"));
const delayedDisableResult = await delayedDisable;
const mobileDelayedDisableNoticeSurvivesNavigation =
  !delayedDisableResult.saved &&
  delayedMobileState.unsavedDisable &&
  !delayedMobileState.enabled &&
  !shouldShowSlashAutoConfirmSaveFailureNotice(delayedMobileState, "/settings") &&
  shouldShowSlashAutoConfirmSaveFailureNotice(delayedMobileState, delayedMobilePathname);
const staleMobileNoticeRequestId = delayedMobileState.requestId;
const newerMobileEnabled = await delayedMobileWriter.set(true);
const staleMobileNoticeRetry = await delayedMobileWriter.retry(staleMobileNoticeRequestId);
const mobileStaleFailureNoticeHidesAfterNewChoice =
  newerMobileEnabled.saved && !shouldShowSlashAutoConfirmSaveFailureNotice(delayedMobileState, delayedMobilePathname);
const mobileStaleNoticeRetryCannotOverrideNewChoice =
  staleMobileNoticeRetry.saved &&
  delayedMobileState.enabled &&
  !delayedMobileState.unsavedDisable &&
  readSlashAutoConfirmPreference(() => delayedMobileValues.get("preference") ?? null);
const preferenceDurability = {
  desktopDefaultOff,
  desktopInvalidReadDefaultsOff,
  desktopFailedOptInStaysOff,
  desktopFailedDisableShowsSafeWarning,
  desktopRetryClearsWarningAndReloads,
  newerDesktopChoiceSupersedesRetry,
  mobileDefaultOff,
  mobileFailedOptInStaysOff,
  mobileFailedDisableShowsSafeWarning,
  mobileRetryClearsWarningAndReloads,
  newerMobileChoiceSupersedesRetry,
  mobileOnThenOffLastChoiceWins,
  mobileOffThenOnLastChoiceWins,
  mobileDelayedDisableNoticeSurvivesNavigation,
  mobileStaleFailureNoticeHidesAfterNewChoice,
  mobileStaleNoticeRetryCannotOverrideNewChoice,
  ...desktopSingleton,
  passed:
    desktopDefaultOff &&
    desktopInvalidReadDefaultsOff &&
    desktopFailedOptInStaysOff &&
    desktopFailedDisableShowsSafeWarning &&
    desktopRetryClearsWarningAndReloads &&
    newerDesktopChoiceSupersedesRetry &&
    mobileDefaultOff &&
    mobileFailedOptInStaysOff &&
    mobileFailedDisableShowsSafeWarning &&
    mobileRetryClearsWarningAndReloads &&
    newerMobileChoiceSupersedesRetry &&
    mobileOnThenOffLastChoiceWins &&
    mobileOffThenOnLastChoiceWins &&
    mobileDelayedDisableNoticeSurvivesNavigation &&
    mobileStaleFailureNoticeHidesAfterNewChoice &&
    mobileStaleNoticeRetryCannotOverrideNewChoice &&
    Object.values(desktopSingleton).every(Boolean),
};

const originChecks: Record<string, boolean> = {
  noSpeechTypedStaysTyped: dictatedOriginAfterWrite("/clear", false, "/clear") === false,
  noSpeechDictatedStaysDictated: dictatedOriginAfterWrite("/clear", true, "/clear") === true,
  dictatedSlashTextBecomesDictated: dictatedOriginAfterWrite("", false, "/clear") === true,
  interimThenEmptyRestoresTyped:
    dictatedOriginAfterWrite("/clear", false, "hello") === true &&
    dictatedOriginAfterWrite("/clear", false, "/clear") === false,
  restoreTypedStaysTyped: dictatedOriginAfterWrite("/clear", false, "/clear") === false,
  restoreDictatedStaysDictated: dictatedOriginAfterWrite("/hello world", true, "/hello world") === true,
};
const originResolution = {
  checks: originChecks,
  passed: Object.values(originChecks).every((value) => value),
};

const requestedDialogs: Array<string> = [];
const unavailableFeedback: string[] = [];
const allowedMobileDispatches: string[] = [];
const productionDesktopCommands = createAgentChatSlashCommands({
  activeTarget: () => ({ agentId: "chief", serverId: "local" }),
  deleteHistory: () => undefined,
  startNewChat: () => undefined,
  compact: () => undefined,
  working: () => false,
  compacting: () => false,
  compactEligible: () => false,
  autoConfirm: () => false,
  requestDialog: (kind) => requestedDialogs.push(kind),
});
const productionMobileCommands = createChatSlashCommands({
  target: { serverId: "local", agentId: "chief" },
  canDeleteHistory: () => false,
  canNewChat: () => false,
  canCompact: () => false,
  autoConfirm: () => false,
  deleteHistory: async () => {
    unavailableFeedback.push("deleteHistory");
  },
  newChat: async () => {
    unavailableFeedback.push("newChat");
  },
  confirmDeleteHistory: () => unavailableFeedback.push("deleteHistory"),
  confirmNewChat: () => unavailableFeedback.push("newChat"),
  requestCompact: () => unavailableFeedback.push("compact"),
  unavailable: () => unavailableFeedback.push("unavailable"),
});
const allowedMobileCommands = createChatSlashCommands({
  target: { serverId: "local", agentId: "chief" },
  canDeleteHistory: () => true,
  canNewChat: () => true,
  canCompact: () => true,
  autoConfirm: () => false,
  deleteHistory: async () => {
    allowedMobileDispatches.push("auto-deleteHistory");
  },
  newChat: async () => {
    allowedMobileDispatches.push("auto-newChat");
  },
  confirmDeleteHistory: () => allowedMobileDispatches.push("deleteHistory"),
  confirmNewChat: () => allowedMobileDispatches.push("newChat"),
  requestCompact: () => allowedMobileDispatches.push("compact"),
  unavailable: () => allowedMobileDispatches.push("unavailable"),
});
for (const command of productionDesktopCommands) {
  try {
    void command.run({ target: { agentId: "chief", serverId: "local" } });
  } catch {
    unavailableFeedback.push("desktop-feedback-error");
  }
}
for (const command of productionMobileCommands) {
  try {
    command.run({ target: { serverId: "local", agentId: "chief" } });
  } catch {
    unavailableFeedback.push("mobile-feedback-error");
  }
}
for (const command of allowedMobileCommands) {
  try {
    command.run({ target: { serverId: "local", agentId: "chief" } });
  } catch {
    allowedMobileDispatches.push("allowed-feedback-error");
  }
}
const desktopNames = productionDesktopCommands
  .map((command) => command.name)
  .sort()
  .join(",");
const mobileNames = productionMobileCommands
  .map((command) => command.name)
  .sort()
  .join(",");
const allowedDispatches = allowedMobileDispatches.join(",");
const production = {
  desktopCommands: desktopNames,
  mobileCommands: mobileNames,
  unavailableFeedbackAttempts: unavailableFeedback.length,
  allowedMobileDispatches: allowedDispatches,
  passed:
    desktopNames === "clear,compact,newchat" &&
    mobileNames === "clear,compact,newchat" &&
    unavailableFeedback.length === 3 &&
    allowedDispatches === "deleteHistory,newChat,compact" &&
    requestedDialogs.length === 0,
};

for (const result of results) result.passed = result.failures.length === 0;

const picker = await runPickerChecks();
const paths = await runSubmitPathChecks(props);

const report = {
  picker,
  paths,
  fallbackMessage: t("composer.error.commandFailed"),
  production,
  compactGuard,
  lifecycle,
  originResolution,
  autoConfirm,
  preferenceDurability,
  cases: results,
  passed:
    Object.values(picker).every(Boolean) &&
    Object.values(paths).every(Boolean) &&
    autoConfirm.passed &&
    preferenceDurability.passed &&
    originResolution.passed &&
    lifecycle.passed &&
    compactGuard.passed &&
    production.passed &&
    results.every((result) => result.passed),
};

Object.assign(globalThis, { __COMPOSER_SLASH_E2E__: JSON.stringify(report) });
