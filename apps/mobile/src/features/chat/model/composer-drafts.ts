import { Directory, File, Paths } from "expo-file-system";
import { AppState } from "react-native";
import { type ComposerDraftFile, type ComposerDraftStorage, createComposerDraftStore } from "./composer-draft-store";

export type {
  ChatDraftTarget,
  ComposerDraftOrigin,
  WritableComposerDraftOrigin,
} from "./composer-draft-store";
export { composerDraftNeedsConfirmation } from "./composer-draft-store";

const DRAFTS_FOLDER = "composer-drafts";

function draftsFolder(): Directory {
  return new Directory(Paths.document, DRAFTS_FOLDER);
}

function deleteQuietly(entry: File | Directory): void {
  try {
    if (entry.exists) entry.delete();
  } catch {}
}

const storage: ComposerDraftStorage = {
  open(account): ComposerDraftFile {
    const file = new File(draftsFolder(), `${encodeURIComponent(account)}.json`);
    return {
      uri: file.uri,
      get exists() {
        return file.exists;
      },
      readText: () => file.textSync(),
      writeText: (text) => file.writeSync(text),
      delete: () => deleteQuietly(file),
    };
  },
  ensureFolder() {
    draftsFolder().create({ intermediates: true, idempotent: true });
  },
  deleteAll() {
    deleteQuietly(draftsFolder());
  },
};

const draftStore = createComposerDraftStore(storage);

export const {
  openAccountComposerDrafts,
  deleteSavedComposerDrafts,
  setComposerDraft,
  setComposerDraftOrigin,
  useComposerDraftSetter,
  useComposerDraftText,
  appendComposerDraft,
  getComposerDraft,
  getComposerDraftOrigin,
  deleteServerDrafts,
} = draftStore;

AppState.addEventListener("change", (state) => {
  if (state !== "active") draftStore.flush();
});
