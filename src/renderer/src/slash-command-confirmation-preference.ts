import { createSignal } from "solid-js";

const SLASH_COMMAND_AUTO_CONFIRM_STORAGE_KEY = "openbot:slash-command-auto-confirm";

export interface SlashCommandAutoConfirmState {
  enabled: boolean;
  unsavedDisable: boolean;
  failedChoice: boolean | null;
  requestId: number;
}

export interface SlashCommandAutoConfirmStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface SlashCommandAutoConfirmWriteResult {
  saved: boolean;
  requestId: number;
}

export function createSlashCommandAutoConfirmPreference(
  storage: SlashCommandAutoConfirmStorage,
  publish: (state: SlashCommandAutoConfirmState) => void,
): {
  read: () => boolean;
  getState: () => SlashCommandAutoConfirmState;
  set: (value: boolean) => SlashCommandAutoConfirmWriteResult;
  retry: (requestId: number) => SlashCommandAutoConfirmWriteResult;
  acceptExternal: () => void;
} {
  const read = (): boolean => {
    try {
      return storage.getItem(SLASH_COMMAND_AUTO_CONFIRM_STORAGE_KEY) === "true";
    } catch {
      return false;
    }
  };
  let state: SlashCommandAutoConfirmState = {
    enabled: read(),
    unsavedDisable: false,
    failedChoice: null,
    requestId: 0,
  };
  let durableEnabled = state.enabled;
  let latestRequest = 0;

  const emit = (next: SlashCommandAutoConfirmState): void => {
    state = next;
    publish(next);
  };

  const set = (value: boolean): SlashCommandAutoConfirmWriteResult => {
    const requestId = ++latestRequest;
    emit({ enabled: value ? state.enabled : false, unsavedDisable: false, failedChoice: null, requestId });
    try {
      storage.setItem(SLASH_COMMAND_AUTO_CONFIRM_STORAGE_KEY, String(value));
      durableEnabled = value;
      emit({ enabled: value, unsavedDisable: false, failedChoice: null, requestId });
      return { saved: true, requestId };
    } catch {
      if (!value) {
        try {
          storage.removeItem(SLASH_COMMAND_AUTO_CONFIRM_STORAGE_KEY);
          durableEnabled = false;
          emit({ enabled: false, unsavedDisable: false, failedChoice: null, requestId });
          return { saved: true, requestId };
        } catch {}
      }
      const enabled = value && durableEnabled;
      emit({
        enabled,
        unsavedDisable: !value && durableEnabled,
        failedChoice: value,
        requestId,
      });
      return { saved: false, requestId };
    }
  };

  const retry = (requestId: number): SlashCommandAutoConfirmWriteResult => {
    if (requestId !== latestRequest || state.failedChoice === null) {
      return { saved: true, requestId: latestRequest };
    }
    return set(state.failedChoice);
  };

  const acceptExternal = (): void => {
    latestRequest += 1;
    durableEnabled = read();
    emit({ enabled: durableEnabled, unsavedDisable: false, failedChoice: null, requestId: latestRequest });
  };

  return { read, getState: () => state, set, retry, acceptExternal };
}

const storage: SlashCommandAutoConfirmStorage = {
  getItem: (key) => window.localStorage.getItem(key),
  setItem: (key, value) => window.localStorage.setItem(key, value),
  removeItem: (key) => window.localStorage.removeItem(key),
};
const [slashCommandAutoConfirmStatus, setSlashCommandAutoConfirmStatus] = createSignal<SlashCommandAutoConfirmState>({
  enabled: false,
  unsavedDisable: false,
  failedChoice: null,
  requestId: 0,
});
const preference = createSlashCommandAutoConfirmPreference(storage, (value) => setSlashCommandAutoConfirmStatus(value));
setSlashCommandAutoConfirmStatus(preference.getState());

function readStorageIntoSignal(event: StorageEvent): void {
  if (event.key !== null && event.key !== SLASH_COMMAND_AUTO_CONFIRM_STORAGE_KEY) return;
  preference.acceptExternal();
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", readStorageIntoSignal);
  import.meta.hot?.dispose(() => {
    window.removeEventListener("storage", readStorageIntoSignal);
  });
}

export function useSlashCommandAutoConfirm(): () => boolean {
  return () => slashCommandAutoConfirmStatus().enabled;
}

export function useSlashCommandAutoConfirmStatus(): () => SlashCommandAutoConfirmState {
  return slashCommandAutoConfirmStatus;
}

export function readSlashCommandAutoConfirm(): boolean {
  return preference.getState().enabled;
}

export function setSlashCommandAutoConfirm(value: boolean): SlashCommandAutoConfirmWriteResult {
  return preference.set(value);
}

export function retrySlashCommandAutoConfirm(requestId: number): SlashCommandAutoConfirmWriteResult {
  return preference.retry(requestId);
}
