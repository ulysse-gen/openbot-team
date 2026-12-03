import { agentSteersTurns } from "@openbot/contracts/agent-providers";
import { attachmentReferenceIds } from "@openbot/contracts/attachment-references";
import type { AgentTask, QueueDelivery } from "@openbot/contracts/ipc";
import { isSlashInput } from "@openbot/contracts/slash-commands";
import {
  isQueueEditRejected,
  queueRecoveryEditId,
  TEAM_QUEUE_RECONCILE_CAPABILITY,
} from "@openbot/contracts/team-protocol/queue-edit-v1";
import type { AgentThreadQueue } from "@openbot/ui/features/conversation/threads/AgentThreadView";
import { currentText } from "@openbot/ui/text";
import { createEffect, createSignal } from "solid-js";
import { actionToast } from "../../../action-toast";
import { refuseUnsupportedSlash } from "../../../slash-input";
import {
  clearStoredThreadQueueEdit,
  copyComposerDraft,
  draftAfterEndedEdit,
  EMPTY_DRAFT,
  queueEditChanged,
  recoverAppliedThreadEdit,
  type StoredThreadQueueEdit,
  storeThreadQueueEdit,
} from "../composer-draft";
import { conversationRuntime } from "../conversation-runtime";
import type { ComposerDraft, ConversationProps } from "../conversation-types";
import { currentConversationTarget } from "./composer-store";

const { t, errorMessage } = currentText();

type Drafts = Record<string, ComposerDraft>;
type ThreadQueueEdit = Omit<StoredThreadQueueEdit, "draft">;

export interface ThreadQueueDeps {
  props: ConversationProps;
  threadDrafts: () => Drafts;
  setThreadDrafts: (update: (current: Drafts) => Drafts) => void;
  edit: () => ThreadQueueEdit | null;
  setEdit: (edit: ThreadQueueEdit | null) => void;
  persist: boolean;
}

export function createThreadQueue(deps: ThreadQueueDeps) {
  const [busy, setBusy] = createSignal(false);
  const runtime = () => conversationRuntime(deps.props).agent;

  function draft(key: string): ComposerDraft {
    return deps.threadDrafts()[key] ?? EMPTY_DRAFT;
  }

  function setDraft(key: string, next: ComposerDraft): void {
    deps.setThreadDrafts((current) => ({ ...current, [key]: next }));
  }

  async function store(edit: StoredThreadQueueEdit, expectedEditId: string | null): Promise<void> {
    if (deps.persist && !(await storeThreadQueueEdit(edit, expectedEditId)))
      throw new Error(t("composer.error.saveEditLocally"));
  }

  function discard(ids: Iterable<string>, serverId: string): void {
    for (const id of ids) void runtime().discardDraftAttachment(id, serverId);
  }

  function editOf(taskId: string | undefined): ThreadQueueEdit | null {
    const edit = deps.edit();
    const target = currentConversationTarget(deps.props);
    return edit &&
      taskId &&
      edit.taskId === taskId &&
      target?.agentId === edit.agentId &&
      target.serverId === edit.serverId
      ? edit
      : null;
  }

  function editsDraft(key: string): boolean {
    const edit = deps.edit();
    return Boolean(edit && edit.draftKey === key && editOf(edit.taskId));
  }

  function draftLocked(key: string | undefined): boolean {
    const edit = deps.edit();
    return Boolean(key && edit?.pendingSave && edit.draftKey === key);
  }

  function keepsAttachment(id: string): boolean {
    const edit = deps.edit();
    return Boolean(
      edit && (edit.originalAttachmentIds.includes(id) || edit.backup.attachments.some((item) => item.id === id)),
    );
  }

  async function finish(edit: ThreadQueueEdit): Promise<boolean> {
    try {
      if (deps.persist && !(await clearStoredThreadQueueEdit(edit.editId)))
        throw new Error(t("composer.error.saveEditLocally"));
    } catch {
      actionToast.error(t("composer.error.saveEditLocally"));
      return false;
    }
    if (deps.edit()?.editId !== edit.editId) return false;
    deps.setEdit(null);
    setDraft(edit.draftKey, draft(edit.draftKey));
    return true;
  }

  async function begin(task: AgentTask, delivery: QueueDelivery, key: string): Promise<void> {
    const target = currentConversationTarget(deps.props);
    if (!target || delivery.status !== "queued" || busy()) return;
    if (deps.edit()?.pendingSave) return;
    if (deps.edit() && !(await cancel())) return;
    const backup = copyComposerDraft(draft(key));
    const edit: ThreadQueueEdit = {
      ...target,
      taskId: task.id,
      draftKey: key,
      deliveryId: delivery.id,
      editId: crypto.randomUUID(),
      originalAttachmentIds: delivery.attachments.map((attachment) => attachment.id),
      originalText: delivery.text,
      backup,
    };
    const edited: ComposerDraft = {
      text: delivery.text,
      attachments: [...delivery.attachments],
      replyToMessageId: delivery.replyToMessageId,
    };
    setBusy(true);
    try {
      await store({ ...edit, draft: edited }, null);
      deps.setEdit(edit);
      setDraft(key, edited);
      await runtime().editQueuedMessage(
        { agentId: target.agentId, action: "begin", deliveryId: delivery.id, editId: edit.editId },
        target.serverId,
      );
      if (backup.attachments.length)
        await runtime().editQueuedMessage(
          {
            agentId: target.agentId,
            action: "retain-attachments",
            deliveryId: delivery.id,
            editId: edit.editId,
            attachmentDraftIds: backup.attachments.map((attachment) => attachment.id),
          },
          target.serverId,
        );
    } catch (error) {
      actionToast.error(errorMessage(error, t("composer.error.holdQueued")));
    } finally {
      setBusy(false);
    }
  }

  async function cancel(): Promise<boolean> {
    const edit = deps.edit();
    if (!edit || busy()) return false;
    if (edit.pendingSave && isSlashInput(edit.pendingSave.text)) {
      actionToast.error(t("composer.error.threadRecoveryUnavailable"));
      return false;
    }
    setBusy(true);
    try {
      await store({ ...edit, draft: draft(edit.draftKey) }, edit.editId);
      await runtime().editQueuedMessage(
        { agentId: edit.agentId, action: "cancel", deliveryId: edit.deliveryId, editId: edit.editId },
        edit.serverId,
      );
    } catch (error) {
      if (!isQueueEditRejected(error)) {
        actionToast.error(errorMessage(error, t("composer.error.cancelEdit")));
        return false;
      }
    } finally {
      setBusy(false);
    }
    if (!(await finish(edit))) return false;
    const kept = new Set([...edit.originalAttachmentIds, ...edit.backup.attachments.map((item) => item.id)]);
    discard(
      draft(edit.draftKey)
        .attachments.map((attachment) => attachment.id)
        .filter((id) => !kept.has(id)),
      edit.serverId,
    );
    setDraft(edit.draftKey, edit.backup);
    return true;
  }

  async function save(key: string): Promise<boolean> {
    const edit = deps.edit();
    if (!edit || edit.draftKey !== key || busy()) return false;
    const current = draft(key);
    let pendingSave = edit.pendingSave;
    if (pendingSave && isSlashInput(pendingSave.text)) {
      const replacementEditId = queueRecoveryEditId(pendingSave.editId);
      if (
        !replacementEditId ||
        (deps.props.server?.kind === "remote" &&
          !deps.props.server.compatibility?.capabilities.includes(TEAM_QUEUE_RECONCILE_CAPABILITY))
      ) {
        actionToast.error(t("composer.error.recoveryUnavailable"));
        return false;
      }
      setBusy(true);
      try {
        await store({ ...edit, draft: current }, edit.editId);
        const outcome = await runtime().reconcileQueuedSave(
          { agentId: edit.agentId, ...pendingSave, replacementEditId },
          edit.serverId,
        );
        if (outcome === "reopened") {
          const { pendingSave: _pending, ...rest } = edit;
          const reopened = { ...rest, editId: replacementEditId };
          await store({ ...reopened, draft: current }, edit.editId);
          deps.setEdit(reopened);
          actionToast.warning(t("composer.error.recoveryReady"));
        } else if (outcome === "applied") {
          if (!deps.persist || !(await recoverAppliedThreadEdit(edit.editId)))
            throw new Error(t("composer.error.saveEditLocally"));
          if (deps.edit()?.editId === edit.editId) {
            deps.setEdit(null);
            const consumed = new Set([...pendingSave.keepAttachmentIds, ...pendingSave.attachmentDraftIds]);
            setDraft(edit.draftKey, {
              ...edit.backup,
              attachments: edit.backup.attachments.filter((item) => !consumed.has(item.id)),
            });
            window.dispatchEvent(new Event("openbot:thread-edit-recovery"));
          }
        } else {
          // Keep the stored edit and its attachment references when the outcome cannot be reopened.
          actionToast.error(t("composer.error.threadRecoveryUnavailable"));
        }
      } catch (error) {
        actionToast.error(errorMessage(error, t("composer.error.threadRecoveryUnavailable")));
      } finally {
        setBusy(false);
      }
      return false;
    }
    if (!pendingSave) {
      const text = current.text.trim();
      if (refuseUnsupportedSlash(text)) return false;
      const referenced = attachmentReferenceIds(text);
      const sent = current.attachments.filter(
        (attachment) => attachment.kind === "image" || referenced.has(attachment.id),
      );
      const original = new Set(edit.originalAttachmentIds);
      const keepAttachmentIds = sent.filter((item) => original.has(item.id)).map((item) => item.id);
      const attachmentDraftIds = sent.filter((item) => !original.has(item.id)).map((item) => item.id);
      if (!text && sent.length === 0) return false;
      setBusy(true);
      try {
        await store({ ...edit, draft: current }, edit.editId);
        await runtime().editQueuedMessage(
          { agentId: edit.agentId, action: "begin", deliveryId: edit.deliveryId, editId: edit.editId },
          edit.serverId,
        );
        if (edit.backup.attachments.length)
          await runtime().editQueuedMessage(
            {
              agentId: edit.agentId,
              action: "retain-attachments",
              deliveryId: edit.deliveryId,
              editId: edit.editId,
              attachmentDraftIds: edit.backup.attachments.map((attachment) => attachment.id),
            },
            edit.serverId,
          );
      } catch (error) {
        setBusy(false);
        if (isQueueEditRejected(error)) await end(new Set());
        else actionToast.error(errorMessage(error, t("composer.error.holdQueued")));
        return false;
      }
      pendingSave = {
        action: "save",
        deliveryId: edit.deliveryId,
        editId: edit.editId,
        text,
        keepAttachmentIds,
        attachmentDraftIds,
      };
      try {
        await store({ ...edit, draft: current, pendingSave }, edit.editId);
      } catch {
        setBusy(false);
        actionToast.error(t("composer.error.saveEditTryAgain"));
        return false;
      }
      deps.setEdit({ ...edit, pendingSave });
    } else {
      setBusy(true);
      try {
        await store({ ...edit, draft: current }, edit.editId);
      } catch {
        setBusy(false);
        actionToast.error(t("composer.error.saveEditLocally"));
        return false;
      }
    }
    try {
      await runtime().editQueuedMessage({ agentId: edit.agentId, ...pendingSave }, edit.serverId);
    } catch (error) {
      if (isQueueEditRejected(error)) {
        setBusy(false);
        await end(new Set(pendingSave.attachmentDraftIds));
      } else actionToast.error(errorMessage(error, t("composer.error.updateQueued")));
      return false;
    } finally {
      setBusy(false);
    }
    if (!(await finish(edit))) return false;
    const sent = new Set([...pendingSave.keepAttachmentIds, ...pendingSave.attachmentDraftIds]);
    const original = new Set(edit.originalAttachmentIds);
    discard(
      [...draft(key).attachments, ...edit.backup.attachments]
        .map((attachment) => attachment.id)
        .filter((id) => !sent.has(id) && !original.has(id)),
      edit.serverId,
    );
    setDraft(key, EMPTY_DRAFT);
    return true;
  }

  async function end(gone: ReadonlySet<string>, keepText = false): Promise<void> {
    const edit = deps.edit();
    if (!edit) return;
    const current = draft(edit.draftKey);
    const changed = queueEditChanged(current, edit.originalText, edit.originalAttachmentIds);
    const backupIds = new Set(edit.backup.attachments.map((attachment) => attachment.id));
    const { next, dropped } = draftAfterEndedEdit(
      {
        ...current,
        attachments: current.attachments.filter(
          (attachment) => !gone.has(attachment.id) && (!keepText || !backupIds.has(attachment.id)),
        ),
      },
      { ...edit.backup, attachments: edit.backup.attachments.filter((attachment) => !gone.has(attachment.id)) },
      edit.originalAttachmentIds,
      changed || keepText,
    );
    if (!(await finish(edit))) return;
    discard(
      dropped.map((attachment) => attachment.id),
      edit.serverId,
    );
    setDraft(edit.draftKey, next);
    if (changed || keepText) actionToast.warning(t("composer.queueEdit.endedKept"));
  }

  createEffect(
    () => {
      const edit = deps.edit();
      if (!edit || edit.pendingSave || busy()) return false;
      const threads = deps.props.threads;
      const task =
        threads?.open?.id === edit.taskId ? threads.open : (threads?.side.thread(edit.taskId)?.task ?? undefined);
      return Boolean(editOf(task?.id) && task?.queue && !task.queue.some((item) => item.id === edit.deliveryId));
    },
    (gone) => {
      if (gone) void end(new Set());
    },
  );

  function view(task: AgentTask | null | undefined, key: string | undefined): AgentThreadQueue | undefined {
    const threads = deps.props.threads;
    const actions = threads?.queueActions;
    const agent = deps.props.agent;
    if (!task?.queue || !threads || !actions || !key) return undefined;
    const edit = editOf(task.id);
    const waits = task.state === "running" || task.hold !== null || threads.running >= threads.limit;
    return {
      deliveries: waits || edit ? task.queue : [],
      editingDeliveryId: edit?.deliveryId ?? null,
      editBusy: busy(),
      onSteer:
        agent && agentSteersTurns(agent, deps.props.modelOptions)
          ? (deliveryId) => actions.steer(task, deliveryId)
          : undefined,
      onCancel: (deliveryId) => actions.cancel(deliveryId),
      onEdit: (delivery) => void begin(task, delivery, key),
      onCancelEdit: () => void cancel(),
      onReorder: (deliveryIds) => actions.reorder(task.id, deliveryIds),
    };
  }

  return { view, save, cancel, editOf, editsDraft, draftLocked, keepsAttachment, busy };
}
