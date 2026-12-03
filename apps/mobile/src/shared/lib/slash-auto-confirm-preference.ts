import * as SecureStore from "expo-secure-store";
import { create } from "zustand";
import {
  createSlashAutoConfirmWriter,
  readSlashAutoConfirmPreference,
  type SlashAutoConfirmPreference,
} from "./slash-auto-confirm-preference-writer";

const key = "openbot.mobile.slash-auto-confirm.v1";
const initialEnabled = readSlashAutoConfirmPreference(() => SecureStore.getItem(key));

export const useSlashAutoConfirmPreference = create<SlashAutoConfirmPreference>(() => ({
  enabled: initialEnabled,
  executionEnabled: initialEnabled,
}));

const writePreference = createSlashAutoConfirmWriter(
  initialEnabled,
  {
    getItem: () => SecureStore.getItem(key),
    setItem: (value) => SecureStore.setItemAsync(key, value),
    removeItem: () => SecureStore.deleteItemAsync(key),
  },
  (state) => useSlashAutoConfirmPreference.setState(state),
);

export function setSlashAutoConfirmPreference(enabled: boolean): Promise<boolean> {
  return writePreference(enabled);
}
