import { createSignal } from "solid-js";

const SLASH_COMMAND_AUTO_CONFIRM_STORAGE_KEY = "openbot:slash-command-auto-confirm";

let unsavedPreference: boolean | undefined;

export function readSlashCommandAutoConfirm(): boolean {
  if (unsavedPreference !== undefined) return unsavedPreference;
  try {
    return window.localStorage.getItem(SLASH_COMMAND_AUTO_CONFIRM_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

function writeSlashCommandAutoConfirm(value: boolean): void {
  try {
    window.localStorage.setItem(SLASH_COMMAND_AUTO_CONFIRM_STORAGE_KEY, String(value));
    unsavedPreference = undefined;
  } catch {
    unsavedPreference = value;
  }
}

const [slashCommandAutoConfirm, setSlashCommandAutoConfirmSignal] = createSignal(readSlashCommandAutoConfirm());

function readStorageIntoSignal(event: StorageEvent): void {
  if (event.key !== null && event.key !== SLASH_COMMAND_AUTO_CONFIRM_STORAGE_KEY) return;
  setSlashCommandAutoConfirmSignal(readSlashCommandAutoConfirm());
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

export function setSlashCommandAutoConfirm(value: boolean): void {
  writeSlashCommandAutoConfirm(value);
  setSlashCommandAutoConfirmSignal(value);
}
