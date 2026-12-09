import {
  resolveSlashSubmission,
  type SlashCommandRegistry,
  suggestSlashCommands,
} from "@openbot/contracts/slash-commands";
import type { QueueEditRequest } from "@openbot/contracts/team-protocol/queue-edit-v1";
import { toast } from "@openbot/ui";
import { ComposerEditor } from "@openbot/ui/features/conversation/ComposerEditor";
import { createComponent, render } from "@solidjs/web";
import { createRoot, createSignal, flush } from "solid-js";
import { actionToast } from "../src/renderer/src/action-toast";
import {
  clearStoredThreadQueueEdit,
  EMPTY_DRAFT,
  readRecoveredThreadDraftsStrict,
  readStoredThreadQueueEdit,
  readThreadEditRecoveries,
  recoverAppliedThreadEdit,
  type StoredThreadQueueEdit,
  storeThreadQueueEdit,
  updateStoredThreadQueueDraft,
  writeRecoveredThreadDrafts,
} from "../src/renderer/src/features/conversation/composer-draft";
import { readStoredComposerDrafts } from "../src/renderer/src/features/conversation/composer-draft-storage";
import { createStableConversationState } from "../src/renderer/src/features/conversation/conversation-controller";
import { composerDraftKey } from "../src/renderer/src/features/conversation/conversation-keys";
import type {
  ComposerDraft,
  ConversationChannelSource,
  ConversationProps,
  ConversationTarget,
} from "../src/renderer/src/features/conversation/conversation-types";
import {
  type ComposerActionsDeps,
  createComposerActions,
} from "../src/renderer/src/features/conversation/stores/composer-actions";
import { createThreadComposerActions } from "../src/renderer/src/features/conversation/stores/thread-composer-actions";
import { createThreadQueue } from "../src/renderer/src/features/conversation/stores/thread-queue-edit";
import { ThreadEditRecovery } from "../src/renderer/src/features/conversation/ThreadEditRecovery";
import { ThreadSendRecovery } from "../src/renderer/src/features/conversation/ThreadSendRecovery";
import { createMockOpenBot } from "../src/renderer/src/preview/mock-openbot";
import {
  readSlashCommandRunOnClick,
  setSlashCommandRunOnClick,
} from "../src/renderer/src/slash-command-confirmation-preference";
import { refuseUnsupportedSlash } from "../src/renderer/src/slash-input";

const COMMANDS = ["clear", "newchat", "compact"].map((name) => ({ name, description: `${name} description` }));
const target: ConversationTarget = { agentId: "chief", serverId: "local" };

const settle = async (): Promise<void> => {
  flush();
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  flush();
};

export async function runPickerChecks(): Promise<Record<string, boolean>> {
  const checks: Record<string, boolean> = {};
  const [value, setValue] = createSignal("");
  const [agentId, setAgentId] = createSignal("chief");
  const [runOnClick, setRunOnClick] = createSignal(false);
  const [shortcut, setShortcut] = createSignal<"enter" | "ctrl-enter">("enter");
  const runs: string[] = [];
  let submits = 0;
  let steers = 0;
  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(
    () =>
      createComponent(ComposerEditor, {
        get agentId() {
          return agentId();
        },
        get value() {
          return value();
        },
        agents: [],
        placeholder: "Message",
        ariaLabel: "Message",
        get sendShortcut() {
          return shortcut();
        },
        disabled: false,
        onValueChange: setValue,
        onSubmit: () => {
          submits += 1;
        },
        onSteer: () => {
          steers += 1;
        },
        get slashCommands() {
          return { commands: COMMANDS, runOnClick: runOnClick(), onRun: (name: string) => runs.push(name) };
        },
      }),
    host,
  );
  await settle();
  const editor = host.querySelector<HTMLElement>(".composer-editor-surface");
  if (!editor) throw new Error("the composer editor did not render");

  const focus = async () => {
    editor.focus();
    editor.dispatchEvent(new FocusEvent("focus"));
    await settle();
  };
  const type = async (text: string) => {
    editor.textContent = text;
    editor.dispatchEvent(new InputEvent("input", { bubbles: true }));
    await settle();
  };
  const press = async (key: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
    editor.dispatchEvent(event);
    await settle();
    return event;
  };
  const options = () =>
    Array.from(document.querySelectorAll<HTMLElement>(".slash-command-picker:not([data-leaving]) [role='option']"));
  const names = () => options().map((option) => option.querySelector("strong")?.textContent ?? "");
  const active = () => {
    const id = editor.getAttribute("aria-activedescendant");
    return id ? (document.getElementById(id)?.querySelector("strong")?.textContent ?? null) : null;
  };
  const open = () => document.querySelector(".slash-command-picker") !== null;

  await focus();
  await type("/");
  checks.bareListsRegistryOrder = names().join(",") === "/clear,/newchat,/compact";
  checks.bareHasNoSelection = active() === null;
  checks.listIsNamed = document.querySelector("[role='listbox']")?.getAttribute("aria-label") === "Commands";
  await press("Enter");
  checks.bareEnterGivesFeedback = runs.length === 0 && submits === 1 && value() === "/";
  await press("Tab");
  checks.bareTabKeepsDraft = value() === "/" && steers === 0;
  await press("ArrowUp");
  checks.arrowUpSelectsLast = active() === "/compact";

  await type("/c");
  checks.prefixFiltersAndSelects = names().join(",") === "/clear,/compact" && active() === "/clear";
  await press("ArrowDown");
  checks.arrowDownMoves = active() === "/compact";
  await press("ArrowDown");
  checks.arrowWraps = active() === "/clear";
  const tab = await press("Tab");
  checks.tabFillsExactName = tab.defaultPrevented && value() === "/clear" && editor.textContent === "/clear";
  const selection = window.getSelection();
  checks.tabKeepsFocusAndCaretAtEnd =
    document.activeElement === editor &&
    selection !== null &&
    selection.rangeCount > 0 &&
    selection.getRangeAt(0).collapsed;

  await type("/co");
  await press("Escape");
  checks.escapeDismissesAndKeepsDraft = !open() && value() === "/co" && active() === null;
  await press("Enter");
  checks.dismissedEnterUsesSubmitPath = submits === 2 && runs.length === 0;
  await type("/com");
  checks.editReopens = open() && active() === "/compact";
  await press("Enter", { shiftKey: true });
  checks.shiftEnterDoesNotRun = runs.length === 0;
  await type("/com");
  await press("Enter", { repeat: true });
  checks.repeatedEnterDoesNotRun = runs.length === 0;
  await press("Enter");
  checks.enterRunsSelection = runs.join(",") === "compact" && submits === 2;

  await type("/zz");
  checks.noMatchShowsStatus = open() && options().length === 0;
  await press("Enter");
  checks.noMatchEnterUsesSubmitPath = submits === 3 && runs.length === 1;

  await type("read /c");
  checks.interiorSlashStaysClosed = !open();
  await type("/c\nmore");
  checks.multilineStaysClosed = !open();

  await type("/c");
  editor.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  await settle();
  checks.compositionHidesPicker = !open();
  await press("Enter", { isComposing: true });
  checks.compositionEnterDoesNothing = runs.length === 1 && submits === 3;
  editor.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  await settle();
  checks.compositionEndReopens = open();

  editor.blur();
  editor.dispatchEvent(new FocusEvent("blur"));
  await settle();
  checks.blurCloses = !open();
  await focus();
  checks.focusReopens = open();
  await press("Escape");
  setAgentId("other");
  setValue("/new");
  await settle();
  checks.targetSwitchResetsDismissal = open() && active() === "/newchat";
  setAgentId("chief");
  setValue("/cl");
  await settle();
  checks.restoredDraftReopens = open() && active() === "/clear";

  const click = async (name: string) => {
    const option = options().find((item) => item.querySelector("strong")?.textContent === name);
    if (!option) throw new Error(`missing option ${name}`);
    const init = { bubbles: true, cancelable: true, pointerType: "mouse", pointerId: 1, button: 0 };
    option.dispatchEvent(new PointerEvent("pointerdown", init));
    option.dispatchEvent(new PointerEvent("pointerup", init));
    option.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    await settle();
  };
  await type("/");
  await click("/newchat");
  checks.clickFillsByDefault = value() === "/newchat" && runs.length === 1;
  setRunOnClick(true);
  await type("/");
  await click("/clear");
  checks.clickRunsWhenChosen = runs.join(",") === "compact,clear";

  setShortcut("ctrl-enter");
  await type("/c");
  const priorRuns = runs.length;
  const newline = await press("Enter");
  checks.plainEnterDoesNotRunWithControlShortcut =
    runs.length === priorRuns && newline.defaultPrevented && value().includes("\n");
  await type("/c");
  await press("Enter", { ctrlKey: true, altKey: true });
  checks.extraModifierDoesNotRun = runs.length === priorRuns;
  await type("/c");
  await press("Enter", { ctrlKey: true });
  checks.controlEnterRunsDestructiveSelection = runs.length === priorRuns + 1 && runs.at(-1) === "clear";
  await type("/");
  const beforeBare = submits;
  await press("Enter", { ctrlKey: true });
  checks.bareControlEnterGivesFeedback = submits === beforeBare + 1 && value() === "/";

  dispose();
  host.remove();
  return checks;
}

export async function runSubmitPathChecks(base: ConversationProps): Promise<Record<string, boolean>> {
  const checks: Record<string, boolean> = {};
  const feedback: string[] = [];
  const realInfo = toast.info;
  toast.info = (message) => {
    feedback.push(String(message));
    return feedback.length;
  };
  let draft: ComposerDraft = EMPTY_DRAFT;
  let channel = false;
  let editing: string | null = null;
  let pendingSave: Extract<QueueEditRequest, { action: "save" }> | null = null;
  let dictatedText: string | undefined;
  const deliveries: string[] = [];
  let runs = 0;
  let release: ((accepted: boolean) => void) | undefined;
  let asynchronous = false;
  const registry: SlashCommandRegistry<ConversationTarget> = [
    {
      name: "ok",
      run: () => {
        runs += 1;
        if (!asynchronous) return true;
        return new Promise<boolean>((resolve) => {
          release = resolve;
        });
      },
    },
  ];
  const unused = () => {};
  const unreached = (): never => {
    throw new Error("the submit path read channel details");
  };
  const channelSource: ConversationChannelSource = {
    id: "channel",
    name: unreached,
    readOnly: unreached,
    author: unreached,
    ownMessage: unreached,
    workers: unreached,
    memberThreadIds: unreached,
    memberAgentIds: unreached,
    browserOwner: unreached,
    workingTurns: unreached,
    interactionAgentName: unreached,
    awaitingReplies: unreached,
    replyView: unreached,
    voiceAgent: unreached,
    HeaderTitle: unreached,
    SettingsPane: unreached,
    AboveComposer: unreached,
    EmptyState: unreached,
  };
  const props: ConversationProps = {
    ...base,
    get channel() {
      return channel ? channelSource : undefined;
    },
  };
  const deps: ComposerActionsDeps = {
    props,
    agentReady: () => true,
    attachmentBusy: () => false,
    uploadFailed: () => false,
    syncAttachmentImports: unused,
    setPastePreviews: unused,
    attachmentImports: new Map(),
    drafts: () => ({ [composerDraftKey(target)]: draft }),
    setDrafts: (update) => {
      const key = composerDraftKey(target);
      draft = update({ [key]: draft })[key] ?? draft;
    },
    editingAgentId: () => (editing ? target.agentId : null),
    setEditingAgentId: unused,
    editingServerId: () => (editing ? target.serverId : null),
    setEditingServerId: unused,
    editingEditId: () => (editing ? "queue-edit" : null),
    setEditingEditId: unused,
    editingDeliveryId: () => editing,
    setEditingDeliveryId: unused,
    editingDraftBackup: () => null,
    setEditingDraftBackup: unused,
    editingOriginalAttachmentIds: () => [],
    setEditingOriginalAttachmentIds: unused,
    editingPendingSave: () => pendingSave,
    setEditingPendingSave: unused,
    submitting: () => false,
    setSubmitting: unused,
    voicePhase: () => "idle",
    voiceThreadKey: () => undefined,
    setComposerError: unused,
    setComposerFocusRequest: unused,
    setShowComposerActions: unused,
    orderedQueuedDeliveries: () => [],
    presentedQueueDeliveries: () => [],
    typing: { idleTimer: undefined, agentId: null },
    voice: { agentId: undefined, serverId: undefined, submitRequest: undefined },
    stopComposerTyping: unused,
    stopVoiceRecording: unused,
    currentTarget: () => target,
    currentDraft: () => draft,
    currentEditingDeliveryId: () => editing,
    clearConversationError: unused,
    clearSubmittedDraft: unused,
    setConversationError: unused,
    followSentMessage: unused,
    pendingSends: {
      list: () => [],
      unsentTexts: () => ({}),
      add: (_target, input) => {
        deliveries.push(input.text);
      },
      retry: unused,
      confirm: unused,
      remove: () => undefined,
      settle: unused,
    },
    attachmentPicker: () => undefined,
    persistQueueEdit: false,
    promptComposerAnswer: () => undefined,
    holdForUnsavedKey: () => false,
    slashCommands: () => registry,
    dictatedDraftText: () => dictatedText,
  };
  const actions = createComposerActions(deps);
  const reset = (text: string) => {
    draft = { text, attachments: [], replyToMessageId: null };
    feedback.length = 0;
    runs = 0;
  };
  const untouched = (text: string) => runs === 0 && deliveries.length === 0 && draft.text === text;

  reset("/zzz");
  actions.submitComposer();
  await settle();
  checks.sendButtonRefusesUnknownWithFeedback = untouched("/zzz") && feedback.length === 1;
  reset("/zzz");
  actions.steerComposer();
  await settle();
  checks.steerNeverSends = untouched("/zzz");
  reset("/zzz");
  actions.submitComposerWithContext("page context", unused);
  await settle();
  checks.contextSendNeverSends = untouched("/zzz");
  channel = true;
  reset("/ok");
  await actions.submitMessage();
  checks.channelNeverRunsOrSends = untouched("/ok") && !actions.slashPickerAvailable();
  channel = false;
  editing = "delivery";
  reset("/ok");
  await actions.submitMessage();
  checks.queueEditNeverSaves = untouched("/ok") && feedback.length === 1 && !actions.slashPickerAvailable();
  reset("/ok");
  const saved = await actions.saveQueuedMessageEdit(draft, {
    ...target,
    deliveryId: "delivery",
    originalAttachmentIds: [],
  });
  checks.voiceQueueEditNeverSaves = !saved && untouched("/ok");
  pendingSave = {
    action: "save",
    deliveryId: "delivery",
    editId: "queue-edit",
    text: " /ok",
    keepAttachmentIds: [],
    attachmentDraftIds: [],
  };
  feedback.length = 0;
  const cancelled = await actions.cancelQueuedMessageEdit();
  checks.pendingSlashCancelPreservesDraft = !cancelled && untouched("/ok") && feedback.length === 1;
  pendingSave = null;
  editing = null;
  reset("/ok");
  dictatedText = "/ok";
  checks.dictatedDraftHidesPicker = !actions.slashPickerAvailable();
  dictatedText = undefined;
  reset("/o");
  actions.runPickedSlashCommand("ok");
  await settle();
  checks.pickedCommandRunsAndClears = runs === 1 && draft.text === "" && deliveries.length === 0;
  reset("/o");
  draft = { ...draft, replyToMessageId: "reply" };
  actions.runPickedSlashCommand("ok");
  await settle();
  checks.pickedCommandKeepsReply = untouched("/o") && draft.replyToMessageId === "reply";
  reset("/ok");
  asynchronous = true;
  const first = actions.submitMessage();
  const second = await actions.submitMessage();
  release?.(true);
  checks.duplicateRunBlocked = (await first) && !second && runs === 1;
  asynchronous = false;
  reset("see /ok");
  await actions.submitMessage();
  checks.interiorSlashStillSends = runs === 0 && deliveries.join(",") === "see /ok";
  checks.unsupportedSurfacesRefuseSlash = refuseUnsupportedSlash("  /ok") && !refuseUnsupportedSlash("see /ok");
  toast.info = realInfo;

  const ranked = suggestSlashCommands([{ name: "newchats" }, { name: "newchat" }, { name: "newtalk" }], "/new");
  checks.rankingShortestThenRegistry =
    ranked?.commands.map((item) => item.name).join(",") === "newchat,newtalk,newchats";
  const exact = suggestSlashCommands([{ name: "newchats" }, { name: "newchat" }], "/newchat");
  checks.rankingExactFirst = exact?.commands[exact.selected]?.name === "newchat";
  const unsupported = resolveSlashSubmission(registry, "/ok", { supported: false, spoken: false, hasContent: false });
  checks.unsupportedContextRefused = unsupported.kind === "refused" && unsupported.reason === "unsupported";

  const attachment = {
    id: "added",
    name: "file.txt",
    size: 1,
    kind: "file" as const,
    mimeType: "text/plain",
    previewKind: "none" as const,
    previewUrl: null,
  };
  const keptAttachment = { ...attachment, id: "kept" };
  const threadDraft: ComposerDraft = {
    text: " /ok",
    attachments: [attachment, keptAttachment],
    replyToMessageId: null,
  };
  const uncertain: Omit<StoredThreadQueueEdit, "draft"> = {
    ...target,
    taskId: "task",
    draftKey: "thread",
    deliveryId: "delivery",
    editId: "thread-edit",
    originalAttachmentIds: [],
    originalText: "old",
    backup: { text: "backup", attachments: [keptAttachment], replyToMessageId: null },
    pendingSave: {
      action: "save",
      deliveryId: "delivery",
      editId: "thread-edit",
      text: " /ok",
      keepAttachmentIds: [],
      attachmentDraftIds: [attachment.id],
    },
  };
  let threadEdit: Omit<StoredThreadQueueEdit, "draft"> | null = uncertain;
  let threadDrafts: Record<string, ComposerDraft> = { thread: threadDraft };
  let runtimeTouched = false;
  let outcome: "reopened" | "applied" | "unavailable" = "reopened";
  const server = base.server;
  if (!server) throw new Error("missing test server");
  let remoteOld = true;
  const mockApi = createMockOpenBot().api;
  let unsafeRequests = 0;
  const discarded: string[] = [];
  const threadProps: ConversationProps = {
    ...base,
    get server(): ConversationProps["server"] {
      return { ...server, kind: remoteOld ? "remote" : "local", compatibility: null };
    },
    runtime: {
      ...mockApi,
      agent: {
        ...mockApi.agent,
        editQueuedMessage: async () => {
          unsafeRequests += 1;
          throw new Error("unexpected queue edit");
        },
        discardDraftAttachment: async (id) => {
          discarded.push(id);
        },
        reconcileQueuedSave: async (request) => {
          runtimeTouched = request.editId === "thread-edit" && request.replacementEditId === "thread-edit-recovery";
          return outcome;
        },
      },
    },
  };
  const realError = actionToast.error;
  const realWarning = actionToast.warning;
  const threadErrors: string[] = [];
  actionToast.error = (message) => {
    threadErrors.push(String(message));
    return 0;
  };
  actionToast.warning = () => 0;
  const threadQueue = createThreadQueue({
    props: threadProps,
    threadDrafts: () => threadDrafts,
    setThreadDrafts: (update) => {
      threadDrafts = update(threadDrafts);
    },
    edit: () => threadEdit,
    setEdit: (value) => {
      threadEdit = value;
    },
    persist: true,
  });
  window.localStorage.setItem("openbot:thread-queue-edit", JSON.stringify({ ...uncertain, draft: threadDraft }));
  const threadSaved = await threadQueue.save("thread");
  const threadCancelled = await threadQueue.cancel();
  checks.oldHostThreadNeverReplaysOrReleases = !threadSaved && !threadCancelled && !runtimeTouched;
  checks.oldHostThreadKeepsDraftAndAttachment =
    threadDrafts.thread === threadDraft &&
    threadEdit === uncertain &&
    threadDrafts.thread?.attachments[0]?.id === "added" &&
    threadErrors.length === 2;
  remoteOld = false;
  await threadQueue.save("thread");
  checks.currentHostThreadReopensWithoutReplay =
    runtimeTouched &&
    threadEdit?.editId === "thread-edit-recovery" &&
    !threadEdit.pendingSave &&
    threadDrafts.thread === threadDraft &&
    window.localStorage.getItem("openbot:thread-queue-edit")?.includes("thread-edit-recovery") === true;
  outcome = "unavailable";
  window.localStorage.setItem("openbot:thread-queue-edit", JSON.stringify({ ...uncertain, draft: threadDraft }));
  threadEdit = uncertain;
  runtimeTouched = false;
  await threadQueue.save("thread");
  checks.threadUnavailableKeepsDraftAndAttachment =
    runtimeTouched && threadEdit === uncertain && threadDrafts.thread === threadDraft;
  outcome = "applied";
  threadEdit = uncertain;
  window.localStorage.setItem("openbot:thread-queue-edit", JSON.stringify({ ...uncertain, draft: threadDraft }));
  await threadQueue.save("thread");
  const appliedDraft = threadDrafts.thread;
  const recovery = readThreadEditRecoveries("thread")[0];
  window.localStorage.setItem(
    "openbot:thread-edit-recovery:attachment-only",
    JSON.stringify({
      editId: "attachment-only",
      draftKey: "thread",
      backup: { ...EMPTY_DRAFT, attachments: [keptAttachment] },
      edited: { ...EMPTY_DRAFT, attachments: [attachment] },
    }),
  );
  const recoveryHost = document.createElement("div");
  document.body.append(recoveryHost);
  let openedFile = "";
  const disposeRecovery = render(
    () =>
      createComponent(ThreadEditRecovery, {
        draftKey: "thread",
        onOpen: (file) => {
          openedFile = file.id;
        },
      }),
    recoveryHost,
  );
  await settle();
  const recoveryButton = [...recoveryHost.querySelectorAll("button")].find(
    (button) => button.textContent === keptAttachment.name,
  );
  recoveryButton?.click();
  checks.threadRecoveryIsReadableAndOpensAttachment =
    recoveryHost.textContent?.includes(" /ok") === true && openedFile === "kept";
  checks.recoveryLabelsDistinguishAttachmentOnlySections =
    recoveryHost.textContent?.includes("Unsent draft from before the edit") === true &&
    recoveryHost.textContent?.includes("Edit already saved to the queue") === true &&
    recoveryHost.textContent?.includes(attachment.name) === true;
  disposeRecovery();
  recoveryHost.remove();
  window.localStorage.removeItem("openbot:thread-edit-recovery:attachment-only");
  checks.threadAppliedPreservesBackupAndText =
    threadEdit === null && appliedDraft?.text === "backup" && recovery?.edited.text === " /ok";
  checks.threadAppliedPreservesOwnedAttachments =
    recovery?.backup.attachments.map((item) => item.id).join(",") === "kept" && !discarded.includes("added");
  checks.threadAppliedClearsPendingAcrossReload = readStoredThreadQueueEdit() === null;
  window.localStorage.setItem(
    "openbot:composer-drafts",
    JSON.stringify({ agents: {}, channels: {}, threads: { thread: "backup" } }),
  );
  createRoot((dispose) => {
    const restored = createStableConversationState({ onTypingChange: () => {} }, true, readStoredComposerDrafts());
    checks.threadImmediateReloadRestoresUnlockedDraft =
      restored.threadQueueEdit() === null &&
      restored.threadDrafts().thread?.text === "backup" &&
      readThreadEditRecoveries("thread")[0]?.edited.text === " /ok";
    restored.setThreadDrafts((all) => ({ ...all, thread: { ...EMPTY_DRAFT, text: "new input" } }));
    flush();
    checks.threadRecoveryDoesNotChangeNewInput = restored.threadDrafts().thread?.text === "new input";
    dispose();
  });
  const newer = {
    ...uncertain,
    editId: "newer",
    deliveryId: "newer-delivery",
    pendingSave: undefined,
    draft: threadDraft,
  };
  await storeThreadQueueEdit(newer, null);
  checks.staleThreadRecoveryDoesNotReplaceNewerEdit =
    !(await recoverAppliedThreadEdit(uncertain.editId)) &&
    readStoredThreadQueueEdit()?.editId === "newer" &&
    readThreadEditRecoveries("thread")[0]?.edited.text === " /ok";
  await clearStoredThreadQueueEdit("newer");
  await threadQueue.save("thread");
  await threadQueue.cancel();
  checks.threadAppliedDoesNotRetryOrCancel = unsafeRequests === 0;
  const legacyPending = { ...EMPTY_DRAFT, text: "uncertain message", attachments: [keptAttachment] };
  writeRecoveredThreadDrafts({ thread: { editId: "experimental", draft: EMPTY_DRAFT, pending: legacyPending } });
  await createRoot(async (dispose) => {
    const state = createStableConversationState({ onTypingChange: () => {} }, true);
    const composer = createThreadComposerActions({
      props: threadProps,
      threadDrafts: state.threadDrafts,
      setThreadDrafts: state.setThreadDrafts,
      pastePreviews: () => [],
      setPastePreviews: () => {},
    });
    state.setThreadDrafts((all) => ({
      ...all,
      thread: { ...EMPTY_DRAFT, text: "new input", attachments: [{ ...keptAttachment, id: "new-file" }] },
    }));
    flush();
    const identity = composer.pendingIdentity("thread");
    if (!identity) throw new Error("missing legacy identity");
    const frame = document.createElement("iframe");
    document.body.append(frame);
    const other = frame.contentWindow;
    if (!other) throw new Error("missing second context");
    let release = () => {};
    let entered = () => {};
    const holding = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const active = other.navigator.locks.request("openbot:thread-send:thread", async () => {
      entered();
      await holding;
    });
    await ready;
    const noticeHost = document.createElement("div");
    document.body.append(noticeHost);
    const disposeNotice = render(
      () => createComponent(ThreadSendRecovery, { composer, draftKey: "thread", onOpen: () => {} }),
      noticeHost,
    );
    await settle();
    checks.activeOtherContextHidesUncertainNotice = !noticeHost.textContent?.includes("Delivery not confirmed");
    checks.legacyResolutionRefusesActiveOtherContext = !(await composer.resolvePendingSend("thread", identity));
    release();
    await active;
    await navigator.locks.request("openbot:thread-send:thread", () => {});
    await settle();
    checks.inactiveUncertainNoticeVisible = noticeHost.textContent?.includes("Delivery not confirmed") === true;
    const openDetails = noticeHost.querySelector("details");
    if (!openDetails) throw new Error("missing pending details");
    openDetails.open = true;
    state.setThreadDrafts((all) => ({
      ...all,
      thread: { ...(all.thread ?? EMPTY_DRAFT), text: "new input while viewing recovery" },
    }));
    await settle();
    checks.pendingDetailsStayOpenWhileTyping = noticeHost.querySelector("details") === openDetails && openDetails.open;
    state.setThreadDrafts((all) => ({ ...all, thread: { ...(all.thread ?? EMPTY_DRAFT), text: "new input" } }));
    await settle();
    disposeNotice();
    noticeHost.remove();
    const changed = { ...legacyPending, text: "replacement" };
    writeRecoveredThreadDrafts({ thread: { editId: "experimental", draft: EMPTY_DRAFT, pending: changed } });
    checks.staleLegacyConfirmationCannotResolveReplacement = !(await composer.resolvePendingSend("thread", identity));
    writeRecoveredThreadDrafts({
      thread: { editId: "experimental", draft: state.threadDrafts().thread ?? EMPTY_DRAFT, pending: legacyPending },
    });
    let hostCalls = 0;
    checks.legacyResolutionPreservesContentAndInput =
      (await composer.resolvePendingSend("thread", identity)) &&
      state.threadDrafts().thread?.text === "new input" &&
      composer.archivedPendingSends("thread")[0]?.text === "uncertain message" &&
      composer.archivedPendingSends("thread")[0]?.attachments[0]?.id === "kept" &&
      hostCalls === 0;
    const beforeSendReload = createStableConversationState({ onTypingChange: () => {} }, true);
    checks.legacyResolutionReloadKeepsNewInput =
      beforeSendReload.threadDrafts().thread?.text === "new input" &&
      beforeSendReload.threadDrafts().thread?.attachments[0]?.id === "new-file";
    let completeSend: (result: boolean) => void = () => {};
    let enteredSend: () => void = () => {};
    const sendEntered = new Promise<void>((resolve) => {
      enteredSend = resolve;
    });
    const sending = composer.send(
      {
        onSend: () => {
          hostCalls++;
          enteredSend();
          return new Promise<boolean>((resolve) => {
            completeSend = resolve;
          });
        },
      },
      "",
      "thread",
    );
    await sendEntered;
    const lockedElsewhere = await other.navigator.locks.request(
      "openbot:thread-send:thread",
      { ifAvailable: true },
      (lock) => !lock,
    );
    const activeIdentity = composer.pendingIdentity("thread");
    checks.liveSendBlocksOtherContextAndStaleResolution =
      lockedElsewhere &&
      !(await composer.resolvePendingSend("thread", identity)) &&
      Boolean(activeIdentity) &&
      !(await composer.resolvePendingSend("thread", activeIdentity ?? ""));
    completeSend(true);
    checks.resolvedLegacyAllowsNewSend = (await sending) && hostCalls === 1;
    const reloaded = createStableConversationState({ onTypingChange: () => {} }, true, {
      agents: {},
      channels: {},
      threads: { thread: EMPTY_DRAFT },
    });
    checks.resolvedLegacyDoesNotRestoreSentDraft =
      (reloaded.threadDrafts().thread?.text ?? "") === "" &&
      composer.archivedPendingSends("thread")[0]?.text === "uncertain message";
    state.setThreadDrafts((all) => ({
      ...all,
      thread: { ...EMPTY_DRAFT, text: "lost delivery", attachments: [keptAttachment] },
    }));
    flush();
    const failed = await composer.send(
      {
        onSend: async () => {
          hostCalls++;
          return false;
        },
      },
      "",
      "thread",
    );
    const lostRecord = readRecoveredThreadDraftsStrict();
    const lostIdentity = composer.pendingIdentity("thread");
    if (!lostIdentity || !lostRecord.thread?.pendingId) throw new Error("missing identified pending send");
    const afterLoss = createStableConversationState({ onTypingChange: () => {} }, true);
    const afterLossComposer = createThreadComposerActions({
      props: threadProps,
      threadDrafts: afterLoss.threadDrafts,
      setThreadDrafts: afterLoss.setThreadDrafts,
      pastePreviews: () => [],
      setPastePreviews: () => {},
    });
    afterLoss.setThreadDrafts((all) => ({ ...all, thread: { ...EMPTY_DRAFT, text: "fresh input" } }));
    flush();
    const savedWithInput = readRecoveredThreadDraftsStrict();
    const savedEntry = savedWithInput.thread;
    if (!savedEntry) throw new Error("missing saved thread send");
    writeRecoveredThreadDrafts({
      ...savedWithInput,
      thread: { ...savedEntry, pending: changed, pendingId: "replacement" },
    });
    checks.staleIdentifiedConfirmationCannotResolveReplacement = !(await afterLossComposer.resolvePendingSend(
      "thread",
      lostIdentity,
    ));
    writeRecoveredThreadDrafts(savedWithInput);
    const callsBeforeResolution = hostCalls;
    const storageBefore = Storage.prototype.setItem;
    try {
      Storage.prototype.setItem = () => {
        throw new Error("storage unavailable");
      };
      checks.identifiedResolutionStorageFailureKeepsPending =
        !(await afterLossComposer.resolvePendingSend("thread", lostIdentity)) &&
        afterLossComposer.pendingIdentity("thread") === lostIdentity &&
        afterLoss.threadDrafts().thread?.text === "fresh input";
    } finally {
      Storage.prototype.setItem = storageBefore;
    }
    checks.identifiedResolutionPreservesContentAndInput =
      !failed &&
      (await afterLossComposer.resolvePendingSend("thread", lostIdentity)) &&
      hostCalls === callsBeforeResolution &&
      afterLoss.threadDrafts().thread?.text === "fresh input" &&
      afterLossComposer
        .archivedPendingSends("thread")
        .some((item) => item.text === "lost delivery" && item.attachments[0]?.id === "kept");
    const afterResolution = createStableConversationState({ onTypingChange: () => {} }, true);
    const afterResolutionComposer = createThreadComposerActions({
      props: threadProps,
      threadDrafts: afterResolution.threadDrafts,
      setThreadDrafts: afterResolution.setThreadDrafts,
      pastePreviews: () => [],
      setPastePreviews: () => {},
    });
    checks.identifiedResolutionReloadAllowsNewSend =
      afterResolution.threadDrafts().thread?.text === "fresh input" &&
      (await afterResolutionComposer.send(
        {
          onSend: async () => {
            hostCalls++;
            return true;
          },
        },
        "",
        "thread",
      )) &&
      hostCalls === callsBeforeResolution + 1;
    const fileOnly = { ...EMPTY_DRAFT, attachments: [keptAttachment] };
    writeRecoveredThreadDrafts({
      thread: { editId: "experimental", draft: EMPTY_DRAFT, pending: fileOnly, pendingId: "attachment-only" },
    });
    let opened = "";
    const attachmentHost = document.createElement("div");
    document.body.append(attachmentHost);
    const disposeAttachments = render(
      () =>
        createComponent(ThreadSendRecovery, {
          composer: afterResolutionComposer,
          draftKey: "thread",
          onOpen: (file) => {
            opened = file.id;
          },
        }),
      attachmentHost,
    );
    await navigator.locks.request("openbot:thread-send:thread", () => {});
    await settle();
    const pendingDetails = [...attachmentHost.querySelectorAll("details")].find(
      (details) => details.querySelector("summary")?.textContent === "View saved message",
    );
    pendingDetails?.querySelector("button")?.click();
    checks.identifiedAttachmentOnlyPendingOpens = opened === "kept";
    opened = "";
    checks.attachmentOnlyResolved = await afterResolutionComposer.resolvePendingSend("thread", "attachment-only");
    await settle();
    const archivedDetails = [...attachmentHost.querySelectorAll("details")].filter(
      (details) => details.querySelector("summary")?.textContent === "Message kept after delivery check",
    );
    archivedDetails.at(-1)?.querySelector("button")?.click();
    checks.identifiedAttachmentOnlyArchiveOpens = opened === "kept";
    disposeAttachments();
    attachmentHost.remove();
    frame.remove();
    dispose();
  });
  window.localStorage.removeItem("openbot:legacy-thread-send-resolution:thread");
  writeRecoveredThreadDrafts({
    thread: { editId: "fault-test", draft: { ...EMPTY_DRAFT, text: "send once", attachments: [keptAttachment] } },
  });
  await createRoot(async (dispose) => {
    const state = createStableConversationState({ onTypingChange: () => {} }, true);
    const composer = createThreadComposerActions({
      props: threadProps,
      threadDrafts: state.threadDrafts,
      setThreadDrafts: state.setThreadDrafts,
      pastePreviews: () => [],
      setPastePreviews: () => {},
    });
    const originalSet = Storage.prototype.setItem;
    let hostCalls = 0;
    const onSend = async () => {
      hostCalls++;
      Storage.prototype.setItem = () => {
        throw new Error("storage full");
      };
      return true;
    };
    try {
      const accepted = await composer.send({ onSend }, "", "thread");
      await settle();
      checks.acceptedStorageFailureDoesNotLeaveResendableDraft =
        accepted && (state.threadDrafts().thread?.text ?? "") === "";
      composer.setText("thread", "new text");
      await settle();
      checks.storageFailureKeepsNewInputVisible = state.threadDrafts().thread?.text === "new text";
    } finally {
      Storage.prototype.setItem = originalSet;
    }
    const restarted = createStableConversationState({ onTypingChange: () => {} }, true);
    const again = createThreadComposerActions({
      props: threadProps,
      threadDrafts: restarted.threadDrafts,
      setThreadDrafts: restarted.setThreadDrafts,
      pastePreviews: () => [],
      setPastePreviews: () => {},
    });
    restarted.setThreadDrafts((all) => ({ ...all, thread: { ...EMPTY_DRAFT, text: "retry" } }));
    checks.unknownSendNeverResendsAfterReload = !(await again.send({ onSend }, "", "thread")) && hostCalls === 1;
    checks.unknownContentVisibleForRecovery = again.pendingSend("thread")?.attachments[0]?.id === "kept";
    dispose();
  });
  window.localStorage.removeItem("openbot:thread-queue-edit");
  const normalEdit = { ...uncertain, editId: "normal-edit", pendingSave: undefined };
  let normalCurrent: Omit<StoredThreadQueueEdit, "draft"> | null = normalEdit;
  let normalDrafts: Record<string, ComposerDraft> = { thread: { ...EMPTY_DRAFT, text: "ordinary" } };
  const normalActions: string[] = [];
  const normalQueue = createThreadQueue({
    props: {
      ...threadProps,
      runtime: {
        ...mockApi,
        agent: {
          ...mockApi.agent,
          editQueuedMessage: async (request) => {
            normalActions.push(request.action);
            return { agentId: "chief", deliveries: [] };
          },
        },
      },
    },
    threadDrafts: () => normalDrafts,
    setThreadDrafts: (update) => {
      normalDrafts = update(normalDrafts);
    },
    edit: () => normalCurrent,
    setEdit: (value) => {
      normalCurrent = value;
    },
    persist: true,
  });
  await storeThreadQueueEdit({ ...normalEdit, draft: normalDrafts.thread ?? EMPTY_DRAFT }, null);
  checks.normalThreadSaveClearsOwnedSlot =
    (await normalQueue.save("thread")) && normalActions.includes("save") && !readStoredThreadQueueEdit();
  normalCurrent = normalEdit;
  normalDrafts = { thread: { ...EMPTY_DRAFT, text: "ordinary" } };
  await storeThreadQueueEdit({ ...normalEdit, draft: normalDrafts.thread ?? EMPTY_DRAFT }, null);
  checks.normalThreadCancelClearsOwnedSlot =
    (await normalQueue.cancel()) && normalActions.includes("cancel") && !readStoredThreadQueueEdit();
  // Hold the real origin-wide lock in a second renderer context while stale
  // mutations queue in this one. The second context replaces the slot first.
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const other = frame.contentWindow;
  if (!other) throw new Error("Second context unavailable");
  window.localStorage.removeItem("openbot:thread-queue-edit");
  const initial = { ...uncertain, draft: threadDraft, pendingSave: undefined };
  const replacement = { ...initial, editId: "different-edit", deliveryId: "different-delivery" };
  checks.threadSlotBegin = await storeThreadQueueEdit(initial, null);
  let releaseOther = () => {};
  let entered = () => {};
  const inside = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const held = new Promise<void>((resolve) => {
    releaseOther = resolve;
  });
  const otherLock = other.navigator.locks.request("openbot:thread-queue-edit", async () => {
    other.localStorage.setItem("openbot:thread-queue-edit", JSON.stringify(replacement));
    entered();
    await held;
  });
  await inside;
  const staleWrite = updateStoredThreadQueueDraft(initial.editId, { ...threadDraft, text: "stale" });
  const staleFinish = clearStoredThreadQueueEdit(initial.editId);
  const staleRecovery = recoverAppliedThreadEdit(initial.editId);
  releaseOther();
  await otherLock;
  checks.staleThreadWriterAndFinishCannotReplaceNewEdit =
    !(await staleWrite) &&
    !(await staleFinish) &&
    !(await staleRecovery) &&
    readStoredThreadQueueEdit()?.editId === replacement.editId;
  checks.threadBeginCannotOverwriteOtherEdit = !(await storeThreadQueueEdit(initial, null));
  const originalStorageWrite = Storage.prototype.setItem;
  try {
    Storage.prototype.setItem = () => {
      throw new Error("storage unavailable");
    };
    let failed = false;
    try {
      await storeThreadQueueEdit(replacement, replacement.editId);
    } catch {
      failed = true;
    }
    checks.threadStorageFailurePreservesExistingEdit =
      failed && readStoredThreadQueueEdit()?.editId === replacement.editId;
  } finally {
    Storage.prototype.setItem = originalStorageWrite;
  }
  const reopened = { ...replacement, editId: "replacement-reopened" };
  checks.threadEditIdentityReplacementIsAtomic =
    (await storeThreadQueueEdit(reopened, replacement.editId)) &&
    !(await updateStoredThreadQueueDraft(replacement.editId, threadDraft)) &&
    (await clearStoredThreadQueueEdit(reopened.editId));
  if (!uncertain.pendingSave) throw new Error("missing pending save");
  const failingEdit = {
    ...uncertain,
    editId: "storage-failure",
    pendingSave: { ...uncertain.pendingSave, editId: "storage-failure" },
    draft: threadDraft,
  };
  await storeThreadQueueEdit(failingEdit, null);
  try {
    Storage.prototype.setItem = () => {
      throw new Error("storage unavailable");
    };
    let failed = false;
    try {
      await recoverAppliedThreadEdit(failingEdit.editId);
    } catch {
      failed = true;
    }
    checks.failedRecoveryWriteKeepsEdit = failed && readStoredThreadQueueEdit()?.editId === failingEdit.editId;
  } finally {
    Storage.prototype.setItem = originalStorageWrite;
  }
  await clearStoredThreadQueueEdit(failingEdit.editId);
  const initialRecovery = readThreadEditRecoveries("thread")[0];
  await storeThreadQueueEdit({ ...uncertain, draft: { ...threadDraft, text: "stale payload" } }, null);
  checks.repeatedRecoveryKeepsFirstCopy =
    (await recoverAppliedThreadEdit(uncertain.editId)) &&
    readThreadEditRecoveries("thread")[0]?.edited.text === initialRecovery?.edited.text;
  window.localStorage.removeItem(`openbot:thread-edit-recovery:${encodeURIComponent(uncertain.editId)}`);
  frame.remove();
  actionToast.error = realError;
  actionToast.warning = realWarning;
  window.localStorage.removeItem("openbot:thread-queue-edit");
  window.localStorage.removeItem("openbot:recovered-thread-drafts");

  checks.clickSettingDefaultsToFill = !readSlashCommandRunOnClick();
  setSlashCommandRunOnClick(true);
  checks.clickSettingPersists =
    readSlashCommandRunOnClick() && window.localStorage.getItem("openbot:slash-command-run-on-click") === "true";
  setSlashCommandRunOnClick(false);
  window.localStorage.removeItem("openbot:slash-command-run-on-click");
  return checks;
}
