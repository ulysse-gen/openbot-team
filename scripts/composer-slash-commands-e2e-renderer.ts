import type { DraftAttachment } from "@openbot/contracts/ipc";
import type { SlashCommand, SlashCommandRegistry } from "@openbot/contracts/slash-commands";
import { currentText } from "@openbot/ui/text";
import { slashCommands as productionMobileCommands } from "../apps/mobile/src/features/chat/model/slash-commands";
import { EMPTY_DRAFT } from "../src/renderer/src/features/conversation/composer-draft";
import { composerDraftKey } from "../src/renderer/src/features/conversation/conversation-keys";
import type {
  ComposerDraft,
  ConversationProps,
  ConversationTarget,
} from "../src/renderer/src/features/conversation/conversation-types";
import { slashCommands as productionDesktopCommands } from "../src/renderer/src/features/conversation/slash-commands";
import { createComposerActions } from "../src/renderer/src/features/conversation/stores/composer-actions";
import type { PendingSendStore } from "../src/renderer/src/features/conversation/stores/pending-send-store";
import {
  STORY_AGENT_STATUS,
  STORY_AGENTS,
  STORY_MODELS,
  STORY_PRESENCE,
  STORY_SERVERS,
} from "../src/renderer/src/preview/fixtures";

const { t, errorMessage } = currentText();
const target: ConversationTarget = { agentId: STORY_AGENTS[0]?.id ?? "chief", serverId: "local" };

interface CaseSetup {
  registry?: SlashCommandRegistry<ConversationTarget>;
  text: string;
  attachments?: DraftAttachment[];
  replyToMessageId?: string | null;
  voice?: { recordingDraftId: string | undefined; onFailed: () => void };
  dictated?: boolean;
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
  deliveries: Array<{ target: ConversationTarget; text: string }>;
  commandRuns: number;
  composerErrors: string[];
  clearedDrafts: ComposerDraft[];
}

const harness: Harness = {
  registry: [],
  draft: EMPTY_DRAFT,
  voice: undefined,
  dictated: false,
  deliveries: [],
  commandRuns: 0,
  composerErrors: [],
  clearedDrafts: [],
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
  promptComposerAnswer: () => undefined,
  holdForUnsavedKey: () => false,
  slashCommands: () => harness.registry,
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
  harness.deliveries = [];
  harness.commandRuns = 0;
  harness.composerErrors = [];
  harness.clearedDrafts = [];

  const submitted = await actions.submitMessage(
    harness.draft,
    target,
    undefined,
    setup.voice,
    false,
    false,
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
    },
  };
}

const results: CaseResult[] = [];

const ordinary = await runCase("emptyRegistryOrdinarySend", {
  registry: productionDesktopCommands,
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

const voiceCase = await runCase("voiceSubmissionSkipsDispatch", {
  registry: [finishingCommand("ok", "run")],
  text: "/ok",
  voice: { recordingDraftId: undefined, onFailed: () => {} },
});
check(voiceCase, "voice dictation submits ordinarily", voiceCase.submitted === true);
check(voiceCase, "voice text reaches delivery", voiceCase.deliveredTexts[0] === "/ok");
check(voiceCase, "the handler never runs", voiceCase.commandRuns === 0);
results.push(voiceCase);

const dictated = await runCase("dictatedSubmissionSkipsDispatch", {
  registry: [finishingCommand("boom", "throw")],
  text: "/boom",
  dictated: true,
});
check(dictated, "dictated text submits ordinarily", dictated.submitted === true);
check(dictated, "dictated text reaches delivery", dictated.deliveredTexts[0] === "/boom");
check(dictated, "the handler never runs", dictated.commandRuns === 0);
check(dictated, "no command error", dictated.composerErrors.length === 0);
results.push(dictated);

const reply = await runCase("replySkipsDispatch", {
  registry: [finishingCommand("ok", "run")],
  text: "/ok",
  replyToMessageId: "message-1",
});
check(reply, "reply text submits ordinarily", reply.submitted === true);
check(reply, "reply text reaches delivery", reply.deliveredTexts[0] === "/ok");
check(reply, "the handler never runs", reply.commandRuns === 0);
results.push(reply);

const attached = await runCase("attachmentSkipsDispatch", {
  registry: [finishingCommand("ok", "run")],
  text: "/ok",
  attachments: [fileAttachment()],
});
check(attached, "attachment text submits ordinarily", attached.submitted === true);
check(attached, "the handler never runs", attached.commandRuns === 0);
results.push(attached);

const nonMatch = await runCase("nonMatchStillSends", {
  registry: [finishingCommand("ok", "run")],
  text: "/OK later",
});
check(nonMatch, "non-match submits ordinarily", nonMatch.submitted === true);
check(nonMatch, "non-match text reaches delivery", nonMatch.deliveredTexts[0] === "/OK later");
check(nonMatch, "the handler never runs", nonMatch.commandRuns === 0);
results.push(nonMatch);

const production = {
  name: "productionRegistriesAreEmpty",
  desktopCommands: productionDesktopCommands.length,
  mobileCommands: productionMobileCommands.length,
  passed: productionDesktopCommands.length === 0 && productionMobileCommands.length === 0,
};

for (const result of results) result.passed = result.failures.length === 0;

const report = {
  fallbackMessage: t("composer.error.commandFailed"),
  production,
  cases: results,
  passed: production.passed && results.every((result) => result.passed),
};

Object.assign(globalThis, { __COMPOSER_SLASH_E2E__: JSON.stringify(report) });
