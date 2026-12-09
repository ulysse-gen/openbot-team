import { isDynamicRecord, isString } from "@openbot/contracts/runtime-values";
import { type SetStateAction, useCallback } from "react";
import { create } from "zustand";
import { outboxChatKey } from "./outbox";

export type ChatDraftTarget = Parameters<typeof outboxChatKey>[0];
export type ComposerDraftOrigin = "typed" | "dictated" | "unknown";
export type WritableComposerDraftOrigin = Exclude<ComposerDraftOrigin, "unknown">;

export interface ComposerDraftFile {
  uri: string;
  exists: boolean;
  readText(): string;
  writeText(text: string): void;
  delete(): void;
}

export interface ComposerDraftStorage {
  open(account: string): ComposerDraftFile;
  ensureFolder(): void;
  deleteAll(): void;
}

interface Draft {
  serverId: string;
  text: string;
  origin: ComposerDraftOrigin;
}

type Drafts = Readonly<Record<string, Draft>>;

const SAVE_DELAY_MS = 300;

function decodeSavedDraft(draft: unknown): Draft | null {
  if (!isDynamicRecord(draft) || !isString(draft.serverId) || !isString(draft.text) || !draft.text) return null;
  const origin = draft.origin === "typed" || draft.origin === "dictated" ? draft.origin : "unknown";
  return { serverId: draft.serverId, text: draft.text, origin };
}

function decodeSavedDrafts(text: string): Drafts {
  const document = JSON.parse(text);
  if (!isDynamicRecord(document) || !isDynamicRecord(document.drafts)) return {};
  return Object.fromEntries(
    Object.entries(document.drafts).flatMap(([key, value]) => {
      const draft = decodeSavedDraft(value);
      return draft ? [[key, draft]] : [];
    }),
  );
}

function readSavedDrafts(file: ComposerDraftFile): Drafts | null {
  let text: string;
  try {
    if (!file.exists) return {};
    text = file.readText();
  } catch {
    return null;
  }
  try {
    return decodeSavedDrafts(text);
  } catch {
    return {};
  }
}

export function composerDraftNeedsConfirmation(origin: ComposerDraftOrigin): boolean {
  return origin !== "typed";
}

export function createComposerDraftStore(storage: ComposerDraftStorage) {
  const useComposerDrafts = create<{ drafts: Drafts }>(() => ({ drafts: {} }));
  let savedDrafts: ComposerDraftFile | null = null;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;

  function deleteQuietly(file: ComposerDraftFile): void {
    try {
      if (file.exists) file.delete();
    } catch {}
  }

  function saveDrafts(): void {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    const file = savedDrafts;
    if (!file) return;
    const { drafts } = useComposerDrafts.getState();
    try {
      if (Object.keys(drafts).length === 0) {
        deleteQuietly(file);
        return;
      }
      storage.ensureFolder();
      file.writeText(JSON.stringify({ version: 1, drafts }));
    } catch {}
  }

  function flush(): void {
    if (saveTimer) saveDrafts();
  }

  useComposerDrafts.subscribe(() => {
    if (!savedDrafts) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(saveDrafts, SAVE_DELAY_MS);
  });

  function openAccountComposerDrafts(account: string | null): void {
    if (saveTimer) saveDrafts();
    const file = account ? storage.open(account) : null;
    const previous = savedDrafts;
    savedDrafts = null;
    if (previous && previous.uri !== file?.uri) deleteQuietly(previous);
    const saved = file ? readSavedDrafts(file) : {};
    useComposerDrafts.setState({ drafts: saved ?? {} });
    savedDrafts = saved ? file : null;
  }

  function deleteSavedComposerDrafts(): void {
    try {
      storage.deleteAll();
    } catch {}
  }

  function writeDraft(
    { serverId }: ChatDraftTarget,
    key: string,
    value: SetStateAction<string>,
    origin: WritableComposerDraftOrigin,
  ): void {
    useComposerDrafts.setState(({ drafts }) => {
      const previous = drafts[key];
      const current = previous?.text ?? "";
      const text = typeof value === "function" ? value(current) : value;
      if (text === current && (!text || previous?.origin === origin)) return {};
      const { [key]: _previous, ...rest } = drafts;
      return { drafts: text ? { ...rest, [key]: { serverId, text, origin } } : rest };
    });
  }

  function setComposerDraft(
    chat: ChatDraftTarget,
    value: SetStateAction<string>,
    origin: WritableComposerDraftOrigin = "typed",
  ): void {
    writeDraft(chat, outboxChatKey(chat), value, origin);
  }

  function setComposerDraftOrigin(chat: ChatDraftTarget, origin: WritableComposerDraftOrigin): void {
    const key = outboxChatKey(chat);
    useComposerDrafts.setState(({ drafts }) => {
      const draft = drafts[key];
      if (!draft || draft.origin === origin) return {};
      return { drafts: { ...drafts, [key]: { ...draft, origin } } };
    });
  }

  function useComposerDraftSetter(
    chat: ChatDraftTarget,
  ): (value: SetStateAction<string>, origin?: WritableComposerDraftOrigin) => void {
    const key = outboxChatKey(chat);
    const { kind, serverId, id } = chat;
    return useCallback(
      (value: SetStateAction<string>, origin: WritableComposerDraftOrigin = "typed") =>
        writeDraft({ kind, serverId, id }, key, value, origin),
      [key, kind, serverId, id],
    );
  }

  function useComposerDraftText(chat: ChatDraftTarget): string {
    const key = outboxChatKey(chat);
    return useComposerDrafts((state) => state.drafts[key]?.text ?? "");
  }

  function appendComposerDraft(chat: ChatDraftTarget, text: string): void {
    setComposerDraft(chat, (current) => (current.trim() ? `${current.trimEnd()}\n${text}` : text));
  }

  function getComposerDraft(chat: ChatDraftTarget): string {
    return useComposerDrafts.getState().drafts[outboxChatKey(chat)]?.text ?? "";
  }

  function getComposerDraftOrigin(chat: ChatDraftTarget): ComposerDraftOrigin {
    return useComposerDrafts.getState().drafts[outboxChatKey(chat)]?.origin ?? "typed";
  }

  function deleteServerDrafts(serverIds: ReadonlySet<string>): void {
    useComposerDrafts.setState(({ drafts }) => {
      const kept = Object.entries(drafts).filter(([, draft]) => !serverIds.has(draft.serverId));
      return kept.length === Object.keys(drafts).length ? {} : { drafts: Object.fromEntries(kept) };
    });
  }

  return {
    openAccountComposerDrafts,
    deleteSavedComposerDrafts,
    flush,
    setComposerDraft,
    setComposerDraftOrigin,
    useComposerDraftSetter,
    useComposerDraftText,
    appendComposerDraft,
    getComposerDraft,
    getComposerDraftOrigin,
    deleteServerDrafts,
  };
}
