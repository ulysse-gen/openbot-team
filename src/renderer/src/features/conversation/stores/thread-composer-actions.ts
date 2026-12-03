import {
  attachmentReferenceIds,
  removeAttachmentReferences,
  serializeAttachmentReference,
} from "@openbot/contracts/attachment-references";
import { INPUT_LIMITS } from "@openbot/contracts/input-limits";
import type { DraftAttachment } from "@openbot/contracts/ipc";
import type { ComposerPasteResult, ComposerSelection } from "@openbot/ui/features/conversation/ComposerEditor";
import { DRAFT_THREAD_ID } from "@openbot/ui/features/conversation/threads/thread-types";
import { currentText } from "@openbot/ui/text";
import { createSignal, onCleanup } from "solid-js";
import { actionToast } from "../../../action-toast";
import { refuseUnsupportedSlash } from "../../../slash-input";
import {
  EMPTY_DRAFT,
  insertAtSelection,
  insertPastedText,
  readLegacySendResolutions,
  readRecoveredThreadDraftsStrict,
  storeLegacySendResolution,
  writeRecoveredThreadDrafts,
} from "../composer-draft";
import { threadDraftKey } from "../conversation-keys";
import { conversationRuntime } from "../conversation-runtime";
import type { ComposerDraft, ConversationProps, ConversationThreads } from "../conversation-types";
import { importPastedFiles, type PastePreview, pastePreviewTracker } from "./composer-actions";
import { currentConversationTarget } from "./composer-store";

const { t, errorMessage } = currentText();

type Drafts = Record<string, ComposerDraft>;

const activeRecoveredSends = new Map<string, string>();
const [activeSendRevision, setActiveSendRevision] = createSignal(0);
function activeSend(key: string | undefined): boolean {
  activeSendRevision();
  return key !== undefined && activeRecoveredSends.has(key);
}

export interface ThreadComposerActionsDeps {
  props: ConversationProps;
  threadDrafts: () => Drafts;
  setThreadDrafts: (update: (current: Drafts) => Drafts) => void;
  pastePreviews: () => readonly PastePreview[];
  setPastePreviews: (update: (current: readonly PastePreview[]) => readonly PastePreview[]) => void;
  draftLocked?: ((key: string) => boolean) | undefined;
  keepsAttachment?: ((id: string) => boolean) | undefined;
}

export function createThreadComposerActions(deps: ThreadComposerActionsDeps) {
  const [recoveryRevision, setRecoveryRevision] = createSignal(0);
  const refreshRecovery = () => setRecoveryRevision((current) => current + 1);
  window.addEventListener("storage", refreshRecovery);
  window.addEventListener("openbot:thread-send-change", refreshRecovery);
  onCleanup(() => {
    window.removeEventListener("storage", refreshRecovery);
    window.removeEventListener("openbot:thread-send-change", refreshRecovery);
  });
  const imports = new Map<string, { key: string; ended: Promise<void>; end: () => void }>();

  function trackImport(requestId: string, key: string): void {
    let end = () => {};
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    imports.set(requestId, { key, ended, end });
  }

  function releaseImport(requestId: string): string | undefined {
    const entry = imports.get(requestId);
    imports.delete(requestId);
    entry?.end();
    return entry?.key;
  }

  async function importsEnded(key: string | undefined): Promise<void> {
    for (;;) {
      const pending = [...imports.values()].filter((entry) => entry.key === key).map((entry) => entry.ended);
      if (!pending.length) return;
      await Promise.all(pending);
    }
  }

  function openDraftKey(): string | undefined {
    const target = currentConversationTarget(deps.props);
    const open = deps.props.threads?.open;
    return target && open !== undefined ? threadDraftKey(target, open?.id ?? DRAFT_THREAD_ID) : undefined;
  }

  function sideDraftKey(id: string): string | undefined {
    const target = currentConversationTarget(deps.props);
    return target ? threadDraftKey(target, id) : undefined;
  }

  function draft(key: string): ComposerDraft {
    return deps.threadDrafts()[key] ?? EMPTY_DRAFT;
  }

  function updateDraft(key: string, update: (draft: ComposerDraft) => ComposerDraft): void {
    if (deps.draftLocked?.(key)) return;
    deps.setThreadDrafts((current) => {
      const next = update(current[key] ?? EMPTY_DRAFT);
      if (next.text || next.attachments.length > 0 || next.replyToMessageId) return { ...current, [key]: next };
      if (!(key in current)) return current;
      const { [key]: _removed, ...rest } = current;
      return rest;
    });
  }

  function discard(attachments: readonly DraftAttachment[], serverId: string): void {
    for (const attachment of attachments)
      if (!deps.keepsAttachment?.(attachment.id))
        void conversationRuntime(deps.props).agent.discardDraftAttachment(attachment.id, serverId);
  }

  let refusedInTask = false;
  function refuseFiles(): void {
    if (refusedInTask) return;
    refusedInTask = true;
    queueMicrotask(() => {
      refusedInTask = false;
    });
    actionToast.error(t("conversation.threads.error.files"));
  }

  function rowImages(key: string): DraftAttachment[] {
    return draft(key).attachments.filter((attachment) => attachment.kind === "image");
  }

  function pendingImages(key: string | undefined): readonly PastePreview[] {
    return key ? deps.pastePreviews().filter((preview) => preview.draftKey === key) : [];
  }

  function removeAttachment(key: string | undefined, id: string): void {
    const target = currentConversationTarget(deps.props);
    if (!key || !target) return;
    const removed = draft(key).attachments.filter((attachment) => attachment.id === id);
    if (!removed.length) return;
    updateDraft(key, (current) => ({
      ...current,
      text: removeAttachmentReferences(current.text, id),
      attachments: current.attachments.filter((attachment) => attachment.id !== id),
    }));
    discard(removed, target.serverId);
  }

  function dropUnreferenced(key: string, serverId: string): void {
    const referenced = attachmentReferenceIds(draft(key).text);
    const unreferenced = draft(key).attachments.filter(
      (attachment) => attachment.kind !== "image" && !referenced.has(attachment.id),
    );
    if (!unreferenced.length) return;
    const ids = new Set(unreferenced.map((attachment) => attachment.id));
    updateDraft(key, (current) => ({
      ...current,
      attachments: current.attachments.filter((attachment) => !ids.has(attachment.id)),
    }));
    discard(unreferenced, serverId);
  }

  function claimImport(requestId: string, serverId: string): boolean {
    const key = openDraftKey();
    if (!key) return false;
    if (!deps.props.threads?.acceptsFiles) {
      refuseFiles();
      return false;
    }
    if (currentConversationTarget(deps.props)?.serverId !== serverId) return false;
    trackImport(requestId, key);
    return true;
  }

  function addFiles(
    key: string,
    serverId: string,
    imported: readonly DraftAttachment[],
    at?: { before: string; selection: ComposerSelection },
  ): ComposerPasteResult | undefined {
    dropUnreferenced(key, serverId);
    const available = Math.max(0, INPUT_LIMITS.attachments - draft(key).attachments.length);
    const accepted = imported.slice(0, available);
    discard(imported.slice(available), serverId);
    if (imported.length > accepted.length)
      actionToast.error(t("composer.error.attachmentLimit", { limit: INPUT_LIMITS.attachments }));
    if (!accepted.length) return;
    const references = accepted
      .map((attachment) => serializeAttachmentReference(attachment.name, attachment.id))
      .join(" ");
    const result = insertAtSelection(draft(key).text, references, at);
    if (result.value.length > INPUT_LIMITS.messageText) {
      discard(accepted, serverId);
      actionToast.error(t("error.agent.messageTooLong"));
      return;
    }
    updateDraft(key, (current) => ({
      ...current,
      text: result.value,
      attachments: [...current.attachments, ...accepted],
    }));
    return result;
  }

  function insertText(
    key: string,
    text: string,
    at: { before: string; selection: ComposerSelection },
  ): ComposerPasteResult | undefined {
    const result = insertPastedText(draft(key).text, text, at);
    if (result) updateDraft(key, (current) => ({ ...current, text: result.value }));
    return result;
  }

  async function pasteFiles(
    files: ReadonlyArray<File | Promise<File>>,
    selection: ComposerSelection,
    key = openDraftKey(),
    text?: string,
  ): Promise<ComposerPasteResult | undefined> {
    const target = currentConversationTarget(deps.props);
    if (!key || !target) return;
    const fallback = (before: string) =>
      text === undefined ? undefined : insertText(key, text, { before, selection });
    if (!deps.props.threads?.acceptsFiles) {
      if (text !== undefined) return fallback(draft(key).text);
      refuseFiles();
      return;
    }
    dropUnreferenced(key, target.serverId);
    const before = draft(key).text;
    const requestId = crypto.randomUUID();
    trackImport(requestId, key);
    const previews = pastePreviewTracker(key, deps.setPastePreviews);
    try {
      const imported = await importPastedFiles(
        files,
        () => draft(key).attachments.length,
        (data) => conversationRuntime(deps.props).agent.importAttachmentData(data, target.serverId),
        previews.onAccepted,
      );
      return addFiles(key, target.serverId, imported, { before, selection }) ?? fallback(before);
    } catch (error) {
      actionToast.error(errorMessage(error, t("composer.error.keepAttachments")));
      return fallback(before);
    } finally {
      previews.stop();
      releaseImport(requestId);
    }
  }

  function setText(key: string | undefined, text: string): void {
    if (key) updateDraft(key, (current) => ({ ...current, text }));
  }

  function setReply(key: string | undefined, replyToMessageId: string | null): void {
    if (key) updateDraft(key, (current) => ({ ...current, replyToMessageId }));
  }

  async function sendUnlocked(
    threads: Pick<ConversationThreads, "onSend">,
    typed: string,
    key = openDraftKey(),
  ): Promise<boolean> {
    const target = currentConversationTarget(deps.props);
    await importsEnded(key);
    if (key && deps.draftLocked?.(key)) return false;
    const images = key ? rowImages(key) : [];
    const typedText = key ? draft(key).text.trim() : typed;
    if (refuseUnsupportedSlash(typedText)) return false;
    const text = typedText || images.map((image) => serializeAttachmentReference(image.name, image.id)).join(" ");
    if (!text) return false;
    const before = key ? draft(key).text : "";
    const attachments = key ? draft(key).attachments : [];
    const replyToMessageId = key && deps.props.threads?.acceptsReplies ? draft(key).replyToMessageId : null;
    const referenced = attachmentReferenceIds(text);
    for (const image of images) referenced.add(image.id);
    let guarded = false;
    let sendId: string | undefined;
    if (key) {
      try {
        const recovered = readRecoveredThreadDraftsStrict();
        const entry = recovered[key];
        const identity =
          entry?.pending && !entry.pendingId ? `legacy:${entry.editId}:${JSON.stringify(entry.pending)}` : undefined;
        const resolved = identity && readLegacySendResolutions(key).some((item) => item.identity === identity);
        if (entry?.pending && !resolved) {
          actionToast.error(t("composer.error.threadSendUnknown"));
          return false;
        }
        if (entry) {
          sendId = crypto.randomUUID();
          recovered[key] = { ...entry, draft: EMPTY_DRAFT, pending: draft(key), pendingId: sendId };
          writeRecoveredThreadDrafts(recovered);
          guarded = true;
          activeRecoveredSends.set(key, sendId);
          setActiveSendRevision((value) => value + 1);
          refreshRecovery();
          updateDraft(key, () => EMPTY_DRAFT);
        }
      } catch {
        if (sendId && activeRecoveredSends.get(key) === sendId) {
          activeRecoveredSends.delete(key);
          setActiveSendRevision((value) => value + 1);
          refreshRecovery();
        }
        actionToast.error(t("composer.error.saveEditLocally"));
        return false;
      }
    }
    try {
      let sent: boolean;
      try {
        sent = await threads.onSend(
          text,
          attachments.filter((attachment) => referenced.has(attachment.id)).map((attachment) => attachment.id),
          replyToMessageId,
        );
      } catch (error) {
        if (!guarded) throw error;
        actionToast.error(t("composer.error.threadSendUnknown"));
        return false;
      }
      if (guarded && key) {
        if (!sent) {
          actionToast.error(t("composer.error.threadSendUnknown"));
          return false;
        }
        let completed = false;
        try {
          const recovered = readRecoveredThreadDraftsStrict();
          const entry = recovered[key];
          if (!entry?.pending || entry.pendingId !== sendId) return true;
          const { pending: _pending, pendingId: _pendingId, ...resolved } = entry;
          recovered[key] = resolved;
          writeRecoveredThreadDrafts(recovered);
          completed = true;
          refreshRecovery();
        } catch {
          actionToast.error(t("composer.error.threadSendUnknown"));
        }
        if (completed && target)
          discard(
            attachments.filter((attachment) => !referenced.has(attachment.id)),
            target.serverId,
          );
        return true;
      }
      if (!sent || !key) return sent;
      const known = new Set(attachments.map((attachment) => attachment.id));
      updateDraft(key, (current) => ({
        ...current,
        text: current.text.startsWith(before) ? current.text.slice(before.length).trimStart() : "",
        attachments: current.attachments.filter((attachment) => !known.has(attachment.id)),
        replyToMessageId: current.replyToMessageId === replyToMessageId ? null : current.replyToMessageId,
      }));
      if (target)
        discard(
          attachments.filter((attachment) => !referenced.has(attachment.id)),
          target.serverId,
        );
      return sent;
    } finally {
      if (key && sendId && activeRecoveredSends.get(key) === sendId) {
        activeRecoveredSends.delete(key);
        setActiveSendRevision((value) => value + 1);
        refreshRecovery();
      }
    }
  }

  async function send(
    threads: Pick<ConversationThreads, "onSend">,
    typed: string,
    key = openDraftKey(),
  ): Promise<boolean> {
    if (!key) return sendUnlocked(threads, typed, key);
    try {
      if (!readRecoveredThreadDraftsStrict()[key]) return sendUnlocked(threads, typed, key);
    } catch {
      actionToast.error(t("composer.error.saveEditLocally"));
      return false;
    }
    if (!navigator.locks) {
      actionToast.error(t("composer.error.saveEditLocally"));
      return false;
    }
    return navigator.locks.request(`openbot:thread-send:${key}`, { ifAvailable: true }, async (lock) => {
      if (!lock) return false;
      return sendUnlocked(threads, typed, key);
    });
  }

  function legacyResolved(key: string, identity: string): boolean {
    return readLegacySendResolutions(key).some((item) => item.identity === identity);
  }

  async function resolveLegacySend(key: string, identity: string): Promise<boolean> {
    if (!navigator.locks || activeSend(key)) return false;
    try {
      return await navigator.locks.request(`openbot:thread-send:${key}`, { ifAvailable: true }, (lock) => {
        if (!lock || pendingIdentity(key) !== identity || !identity.startsWith("legacy:")) return false;
        const entry = readRecoveredThreadDraftsStrict()[key];
        if (!entry?.pending || entry.pendingId || legacyResolved(key, identity)) return false;
        storeLegacySendResolution(key, identity, entry.pending);
        refreshRecovery();
        window.dispatchEvent(new Event("openbot:thread-send-change"));
        return true;
      });
    } catch {
      actionToast.error(t("composer.error.saveEditLocally"));
      return false;
    }
  }

  function archivedLegacySends(key: string | undefined): ComposerDraft[] {
    recoveryRevision();
    if (!key) return [];
    try {
      return readLegacySendResolutions(key).map((item) => item.pending);
    } catch {
      return [];
    }
  }

  function pendingSend(key: string | undefined): ComposerDraft | undefined {
    recoveryRevision();
    deps.threadDrafts();
    if (!key) return undefined;
    try {
      const entry = readRecoveredThreadDraftsStrict()[key];
      const identity =
        entry?.pending && !entry.pendingId ? `legacy:${entry.editId}:${JSON.stringify(entry.pending)}` : undefined;
      return identity && legacyResolved(key, identity) ? undefined : entry?.pending;
    } catch {
      return undefined;
    }
  }

  function pendingIdentity(key: string | undefined): string | undefined {
    recoveryRevision();
    deps.threadDrafts();
    if (!key) return undefined;
    try {
      const entry = readRecoveredThreadDraftsStrict()[key];
      return entry?.pending
        ? (entry.pendingId ?? `legacy:${entry.editId}:${JSON.stringify(entry.pending)}`)
        : undefined;
    } catch {
      return undefined;
    }
  }

  return {
    pendingSend,
    pendingIdentity,
    activeSend,
    resolveLegacySend,
    archivedLegacySends,
    openDraftKey,
    sideDraftKey,
    draft,
    rowImages,
    pendingImages,
    removeAttachment,
    addFiles,
    pasteFiles,
    claimImport,
    releaseImport,
    importsEnded,
    setText,
    setReply,
    send,
  };
}
