import { attachmentReferenceIds } from "@openbot/contracts/attachment-references";
import { serializeChatTagReference } from "@openbot/contracts/chat-tag-references";
import { INPUT_LIMITS } from "@openbot/contracts/input-limits";
import {
  type DraftAttachment,
  isAttachmentSummary,
  type MarketplaceSkillDetail,
  SKILL_CREATION_REQUEST,
} from "@openbot/contracts/ipc";
import { isDynamicRecord, isString } from "@openbot/contracts/runtime-values";
import { decodeQueueEditRequest, type QueueEditRequest } from "@openbot/contracts/team-protocol/queue-edit-v1";
import { skillExamplePrompt } from "@openbot/ui/components/SkillPreview";
import type { ComposerSelection } from "@openbot/ui/features/conversation/ComposerEditor";
import type { ComposerDraft } from "./conversation-types";

export const EMPTY_DRAFT: ComposerDraft = {
  text: "",
  attachments: [],
  replyToMessageId: null,
};

export function copyComposerDraft(draft: ComposerDraft): ComposerDraft {
  return {
    text: draft.text,
    attachments: [...draft.attachments],
    replyToMessageId: draft.replyToMessageId,
  };
}

export function appendSkillExample(
  draft: ComposerDraft,
  skill: Pick<MarketplaceSkillDetail, "id" | "name" | "examplePrompt">,
): ComposerDraft {
  return appendDraftLine(
    draft,
    `${serializeChatTagReference("skill", skill.name, skill.id)} ${skillExamplePrompt(skill)}`,
  );
}

export function appendSkillCreationRequest(draft: ComposerDraft): ComposerDraft {
  return appendDraftLine(draft, SKILL_CREATION_REQUEST);
}

export function appendDraftText(draft: ComposerDraft, text: string): ComposerDraft {
  const trimmed = text.trim();
  return trimmed ? appendDraftLine(draft, trimmed) : draft;
}

function appendDraftLine(draft: ComposerDraft, line: string): ComposerDraft {
  return { ...draft, text: draft.text ? `${draft.text}\n${line}` : line };
}

export const QUEUE_EDIT_STORAGE_KEY = "openbot:queue-edit";
type StoredQueueSave = Extract<QueueEditRequest, { action: "save" }>;
export interface StoredQueueEdit {
  agentId: string;
  serverId: string;
  deliveryId: string;
  editId: string;
  originalAttachmentIds: string[];
  originalText?: string;
  draft: ComposerDraft;
  backup: ComposerDraft;
  pendingSave?: StoredQueueSave;
}
function isComposerDraft(value: unknown): value is ComposerDraft {
  return (
    isDynamicRecord(value) &&
    isString(value.text) &&
    Array.isArray(value.attachments) &&
    value.attachments.every(isAttachmentSummary) &&
    (value.replyToMessageId === null || isString(value.replyToMessageId))
  );
}
export function clearStoredQueueEdit(): void {
  try {
    window.localStorage.removeItem(QUEUE_EDIT_STORAGE_KEY);
  } catch {}
}
export function readStoredQueueEdit(): StoredQueueEdit | null {
  try {
    return decodeStoredQueueEdit(JSON.parse(window.localStorage.getItem(QUEUE_EDIT_STORAGE_KEY) ?? "null"));
  } catch {
    return null;
  }
}

function decodeStoredQueueEdit(value: unknown): StoredQueueEdit | null {
  if (
    !isDynamicRecord(value) ||
    !isString(value.agentId) ||
    !isString(value.serverId) ||
    !isString(value.deliveryId) ||
    !isString(value.editId) ||
    !Array.isArray(value.originalAttachmentIds) ||
    !value.originalAttachmentIds.every(isString) ||
    (value.originalText !== undefined && !isString(value.originalText)) ||
    !isComposerDraft(value.draft) ||
    !isComposerDraft(value.backup)
  )
    return null;
  let pendingSave: StoredQueueSave | undefined;
  if (value.pendingSave !== undefined) {
    try {
      const decoded = decodeQueueEditRequest(value.pendingSave);
      if (decoded.action !== "save" || decoded.editId !== value.editId || decoded.deliveryId !== value.deliveryId)
        return null;
      pendingSave = decoded;
    } catch {
      return null;
    }
  }
  return {
    agentId: value.agentId,
    serverId: value.serverId,
    deliveryId: value.deliveryId,
    editId: value.editId,
    originalAttachmentIds: value.originalAttachmentIds,
    ...(isString(value.originalText) ? { originalText: value.originalText } : {}),
    draft: value.draft,
    backup: value.backup,
    ...(pendingSave ? { pendingSave } : {}),
  };
}

export function draftAfterEndedEdit(
  draft: ComposerDraft,
  backup: ComposerDraft,
  originalAttachmentIds: readonly string[],
  changed: boolean,
): { next: ComposerDraft; dropped: DraftAttachment[] } {
  const original = new Set(originalAttachmentIds);
  const added = draft.attachments.filter((attachment) => !original.has(attachment.id));
  if (!changed) return { next: backup, dropped: added };
  const attachments = [...backup.attachments, ...added];
  const before = backup.text.trim();
  return {
    next: {
      text: before ? `${backup.text}\n\n${draft.text}` : draft.text,
      attachments: attachments.slice(0, INPUT_LIMITS.attachments),
      replyToMessageId: before ? backup.replyToMessageId : draft.replyToMessageId,
    },
    dropped: attachments.slice(INPUT_LIMITS.attachments),
  };
}

export function queueEditChanged(
  draft: ComposerDraft,
  originalText: string | undefined,
  originalAttachmentIds: readonly string[],
): boolean {
  const original = new Set(originalAttachmentIds);
  return (
    originalText === undefined ||
    draft.text !== originalText ||
    draft.attachments.length !== originalAttachmentIds.length ||
    draft.attachments.some((attachment) => !original.has(attachment.id))
  );
}

const RECOVERED_THREAD_DRAFTS_KEY = "openbot:recovered-thread-drafts";
export interface RecoveredThreadDraft {
  editId: string;
  draft: ComposerDraft;
  pending?: ComposerDraft;
  pendingId?: string;
}

export function readRecoveredThreadDrafts(): Record<string, RecoveredThreadDraft> {
  try {
    return readRecoveredThreadDraftsStrict();
  } catch {
    return {};
  }
}

export function readRecoveredThreadDraftsStrict(): Record<string, RecoveredThreadDraft> {
  const value = JSON.parse(window.localStorage.getItem(RECOVERED_THREAD_DRAFTS_KEY) ?? "{}");
  if (!isDynamicRecord(value)) throw new Error("Invalid recovered thread drafts.");
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      if (
        !isDynamicRecord(item) ||
        !isString(item.editId) ||
        !isComposerDraft(item.draft) ||
        (item.pending !== undefined && !isComposerDraft(item.pending)) ||
        (item.pendingId !== undefined && (!isString(item.pendingId) || !item.pending))
      )
        throw new Error("Invalid recovered thread draft.");
      return [
        key,
        {
          editId: item.editId,
          draft: item.draft,
          ...(item.pending ? { pending: item.pending } : {}),
          ...(item.pendingId ? { pendingId: item.pendingId } : {}),
        },
      ];
    }),
  );
}

export function writeRecoveredThreadDrafts(drafts: Record<string, RecoveredThreadDraft>): void {
  window.localStorage.setItem(RECOVERED_THREAD_DRAFTS_KEY, JSON.stringify(drafts));
}

const LEGACY_SEND_RESOLUTION_PREFIX = "openbot:legacy-thread-send-resolution:";

export function readLegacySendResolutions(key: string): { identity: string; pending: ComposerDraft }[] {
  const value = JSON.parse(
    window.localStorage.getItem(LEGACY_SEND_RESOLUTION_PREFIX + encodeURIComponent(key)) ?? "[]",
  );
  if (
    !Array.isArray(value) ||
    !value.every((item) => isDynamicRecord(item) && isString(item.identity) && isComposerDraft(item.pending))
  )
    throw new Error("Invalid saved thread send recovery.");
  return value;
}

export function storeLegacySendResolution(key: string, identity: string, pending: ComposerDraft): void {
  const items = readLegacySendResolutions(key);
  if (!items.some((item) => item.identity === identity)) {
    items.push({ identity, pending });
    window.localStorage.setItem(LEGACY_SEND_RESOLUTION_PREFIX + encodeURIComponent(key), JSON.stringify(items));
  }
}

export const THREAD_QUEUE_EDIT_STORAGE_KEY = "openbot:thread-queue-edit";
export interface StoredThreadQueueEdit extends StoredQueueEdit {
  taskId: string;
  draftKey: string;
}

export function readStoredThreadQueueEdit(): StoredThreadQueueEdit | null {
  try {
    return decodeStoredThreadQueueEdit(
      JSON.parse(window.localStorage.getItem(THREAD_QUEUE_EDIT_STORAGE_KEY) ?? "null"),
    );
  } catch {
    return null;
  }
}

function decodeStoredThreadQueueEdit(value: unknown): StoredThreadQueueEdit | null {
  const edit = decodeStoredQueueEdit(value);
  if (!edit || !isDynamicRecord(value) || !isString(value.taskId) || !isString(value.draftKey)) return null;
  return { ...edit, taskId: value.taskId, draftKey: value.draftKey };
}

// Every writer, including the debounced writer, must use this lock. The callback
// does not await network work, so other windows are blocked only during storage I/O.
async function mutateThreadQueueEdit(
  change: (current: StoredThreadQueueEdit | null) => StoredThreadQueueEdit | null | undefined,
): Promise<boolean> {
  if (!navigator.locks) throw new Error("Thread edit storage locking is unavailable.");
  return navigator.locks.request("openbot:thread-queue-edit", () => {
    const raw = window.localStorage.getItem(THREAD_QUEUE_EDIT_STORAGE_KEY);
    const current = raw === null ? null : decodeStoredThreadQueueEdit(JSON.parse(raw));
    if (raw !== null && !current) throw new Error("Invalid saved thread edit.");
    const next = change(current);
    if (next === undefined) return false;
    if (next === null) window.localStorage.removeItem(THREAD_QUEUE_EDIT_STORAGE_KEY);
    else window.localStorage.setItem(THREAD_QUEUE_EDIT_STORAGE_KEY, JSON.stringify(next));
    return true;
  });
}

const THREAD_EDIT_RECOVERY_PREFIX = "openbot:thread-edit-recovery:";

export interface ThreadEditRecovery {
  editId: string;
  draftKey: string;
  backup: ComposerDraft;
  edited: ComposerDraft;
}

export function readThreadEditRecoveries(draftKey: string): ThreadEditRecovery[] {
  const items: ThreadEditRecovery[] = [];
  for (let i = 0; i < window.localStorage.length; i++) {
    const key = window.localStorage.key(i);
    if (!key?.startsWith(THREAD_EDIT_RECOVERY_PREFIX)) continue;
    try {
      const item = JSON.parse(window.localStorage.getItem(key) ?? "null");
      if (
        isDynamicRecord(item) &&
        isString(item.editId) &&
        item.draftKey === draftKey &&
        isComposerDraft(item.backup) &&
        isComposerDraft(item.edited)
      ) {
        items.push({ editId: item.editId, draftKey, backup: item.backup, edited: item.edited });
      }
    } catch {}
  }
  return items;
}

export async function recoverAppliedThreadEdit(editId: string): Promise<boolean> {
  return mutateThreadQueueEdit((current) => {
    if (current?.editId !== editId || !current.pendingSave) return undefined;
    const gone = new Set([...current.pendingSave.keepAttachmentIds, ...current.pendingSave.attachmentDraftIds]);
    const originals = new Set(current.originalAttachmentIds);
    const backup = { ...current.backup, attachments: current.backup.attachments.filter((item) => !gone.has(item.id)) };
    const backupIds = new Set(backup.attachments.map((item) => item.id));
    const edited = {
      ...current.draft,
      attachments: current.draft.attachments.filter(
        (item) => !gone.has(item.id) && !originals.has(item.id) && !backupIds.has(item.id),
      ),
    };
    const key = THREAD_EDIT_RECOVERY_PREFIX + encodeURIComponent(editId);
    const raw = window.localStorage.getItem(key);
    if (raw === null)
      window.localStorage.setItem(key, JSON.stringify({ editId, draftKey: current.draftKey, backup, edited }));
    else {
      const existing = JSON.parse(raw);
      if (
        !isDynamicRecord(existing) ||
        existing.editId !== editId ||
        existing.draftKey !== current.draftKey ||
        !isComposerDraft(existing.backup) ||
        !isComposerDraft(existing.edited)
      )
        throw new Error("Invalid saved thread recovery.");
    }
    return null;
  });
}

export function storeThreadQueueEdit(edit: StoredThreadQueueEdit, expectedEditId: string | null): Promise<boolean> {
  return mutateThreadQueueEdit((current) => {
    if ((current?.editId ?? null) !== expectedEditId) return undefined;
    if (
      current?.pendingSave &&
      current.editId === edit.editId &&
      JSON.stringify(current.pendingSave) !== JSON.stringify(edit.pendingSave)
    )
      return undefined;
    return edit;
  });
}

export function updateStoredThreadQueueDraft(editId: string, draft: ComposerDraft): Promise<boolean> {
  return mutateThreadQueueEdit((current) =>
    current?.editId === editId && !current.pendingSave ? { ...current, draft } : undefined,
  );
}

export function clearStoredThreadQueueEdit(expectedEditId: string): Promise<boolean> {
  return mutateThreadQueueEdit((current) => (current?.editId === expectedEditId ? null : undefined));
}

// Sign-out clears the slot under the same lock as ordinary edit mutations.
export function clearAllStoredThreadQueueEdits(): Promise<boolean> {
  return mutateThreadQueueEdit(() => {
    const keys = Array.from({ length: window.localStorage.length }, (_, i) => window.localStorage.key(i));
    for (const key of keys)
      if (key?.startsWith(THREAD_EDIT_RECOVERY_PREFIX) || key?.startsWith(LEGACY_SEND_RESOLUTION_PREFIX))
        window.localStorage.removeItem(key);
    return null;
  });
}

export function rowAttachments(text: string, attachments: readonly DraftAttachment[]): DraftAttachment[] {
  const referencedIds = attachmentReferenceIds(text);
  return attachments.filter((attachment) => attachment.kind === "image" || !referencedIds.has(attachment.id));
}

export function insertAtSelection(
  current: string,
  inserted: string,
  at: { before: string; selection: ComposerSelection } | undefined,
): { value: string; caret: number } {
  const selection = at && current === at.before ? at.selection : undefined;
  if (!selection) {
    const value = [current, inserted].filter(Boolean).join(" ");
    return { value, caret: value.length };
  }
  const value = `${current.slice(0, selection.start)}${inserted}${current.slice(selection.end)}`;
  return { value, caret: selection.start + inserted.length };
}

export function insertPastedText(
  current: string,
  text: string,
  at: { before: string; selection: ComposerSelection } | undefined,
): { value: string; caret: number } | undefined {
  const result = insertAtSelection(current, text, at);
  const over = result.value.length - INPUT_LIMITS.messageText;
  if (over <= 0) return result;
  let end = text.length - over;
  if (end > 0 && /[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end -= 1;
  return end > 0 ? insertAtSelection(current, text.slice(0, end), at) : undefined;
}
