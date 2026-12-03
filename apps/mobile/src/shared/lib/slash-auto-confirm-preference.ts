import * as SecureStore from "expo-secure-store";
import { create } from "zustand";

interface SlashAutoConfirmPreference {
  enabled: boolean;
}

const key = "openbot.mobile.slash-auto-confirm.v1";

function decode(stored: string | null): SlashAutoConfirmPreference {
  let value: unknown = null;
  try {
    value = stored === null ? null : JSON.parse(stored);
  } catch {
    value = null;
  }
  const fields = new Map<string, unknown>(typeof value === "object" && value !== null ? Object.entries(value) : []);
  return { enabled: fields.get("enabled") === true };
}

function read(): SlashAutoConfirmPreference {
  try {
    return decode(SecureStore.getItem(key));
  } catch {
    return { enabled: false };
  }
}

export const useSlashAutoConfirmPreference = create<SlashAutoConfirmPreference>(read);

export function setSlashAutoConfirmPreference(enabled: boolean): void {
  useSlashAutoConfirmPreference.setState({ enabled });
  SecureStore.setItemAsync(key, JSON.stringify({ enabled })).catch(() => undefined);
}
