import { createSignal } from "solid-js";

const SLASH_COMMAND_AUTO_CONFIRM_STORAGE_KEY = "openbot:slash-command-auto-confirm";

export interface SlashCommandAutoConfirmStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function createSlashCommandAutoConfirmPreference(
  storage: SlashCommandAutoConfirmStorage,
  publish: (value: boolean) => void,
): { read: () => boolean; set: (value: boolean) => boolean } {
  const read = (): boolean => {
    try {
      return storage.getItem(SLASH_COMMAND_AUTO_CONFIRM_STORAGE_KEY) === "true";
    } catch {
      return false;
    }
  };

  const set = (value: boolean): boolean => {
    if (!value) publish(false);
    try {
      storage.setItem(SLASH_COMMAND_AUTO_CONFIRM_STORAGE_KEY, String(value));
      if (value) publish(true);
      return true;
    } catch {
      if (value) return false;
      try {
        storage.removeItem(SLASH_COMMAND_AUTO_CONFIRM_STORAGE_KEY);
        return true;
      } catch {
        return false;
      }
    }
  };

  return { read, set };
}

const storage: SlashCommandAutoConfirmStorage = {
  getItem: (key) => window.localStorage.getItem(key),
  setItem: (key, value) => window.localStorage.setItem(key, value),
  removeItem: (key) => window.localStorage.removeItem(key),
};
const [slashCommandAutoConfirm, setSlashCommandAutoConfirmSignal] = createSignal(false);
const preference = createSlashCommandAutoConfirmPreference(storage, (value) => setSlashCommandAutoConfirmSignal(value));
setSlashCommandAutoConfirmSignal(preference.read());

function readStorageIntoSignal(event: StorageEvent): void {
  if (event.key !== null && event.key !== SLASH_COMMAND_AUTO_CONFIRM_STORAGE_KEY) return;
  setSlashCommandAutoConfirmSignal(preference.read());
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", readStorageIntoSignal);
  import.meta.hot?.dispose(() => {
    window.removeEventListener("storage", readStorageIntoSignal);
  });
}

export function useSlashCommandAutoConfirm(): () => boolean {
  return slashCommandAutoConfirm;
}

export function readSlashCommandAutoConfirm(): boolean {
  return preference.read();
}

export function setSlashCommandAutoConfirm(value: boolean): boolean {
  return preference.set(value);
}
