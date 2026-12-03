import { composerDraftKey } from "../conversation-keys";
import type { ComposerDraft, ConversationTarget } from "../conversation-types";

export interface DictatedDraftTracker {
  note: (target: ConversationTarget, text: string) => void;
  textAt: (target: ConversationTarget) => string | undefined;
  setDrafts: (update: (current: Record<string, ComposerDraft>) => Record<string, ComposerDraft>) => void;
}

export function createDictatedDraftTracker(
  setDrafts: (update: (current: Record<string, ComposerDraft>) => Record<string, ComposerDraft>) => void,
): DictatedDraftTracker {
  const texts = new Map<string, string>();
  return {
    note: (target, text) => {
      texts.set(composerDraftKey(target), text);
    },
    textAt: (target) => texts.get(composerDraftKey(target)),
    setDrafts: (update) => {
      setDrafts((current) => {
        const next = update(current);
        for (const [key, text] of texts) {
          if (next[key]?.text !== text) texts.delete(key);
        }
        return next;
      });
    },
  };
}
