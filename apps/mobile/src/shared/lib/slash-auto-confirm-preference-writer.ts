export interface SlashAutoConfirmPreference {
  enabled: boolean;
  pending: boolean;
  unsavedDisable: boolean;
  failedChoice: boolean | null;
  requestId: number;
}

export interface SlashAutoConfirmWriteResult {
  saved: boolean;
  requestId: number;
}

export interface SlashAutoConfirmStorage {
  getItem(): string | null;
  setItem(value: string): Promise<void>;
  removeItem(): Promise<void>;
}

export function shouldShowSlashAutoConfirmSaveFailureNotice(
  state: SlashAutoConfirmPreference,
  pathname: string,
): boolean {
  return state.unsavedDisable && pathname !== "/settings";
}

export function readSlashAutoConfirmPreference(getItem: () => string | null): boolean {
  let value: unknown = null;
  try {
    const stored = getItem();
    value = stored === null ? null : JSON.parse(stored);
  } catch {
    value = null;
  }
  const fields = new Map<string, unknown>(typeof value === "object" && value !== null ? Object.entries(value) : []);
  return fields.get("enabled") === true;
}

export function createSlashAutoConfirmWriter(
  initialEnabled: boolean,
  storage: SlashAutoConfirmStorage,
  publish: (state: SlashAutoConfirmPreference) => void,
): {
  set: (enabled: boolean) => Promise<SlashAutoConfirmWriteResult>;
  retry: (requestId: number) => Promise<SlashAutoConfirmWriteResult>;
} {
  let durableEnabled = initialEnabled;
  let effectiveEnabled = initialEnabled;
  let latestRequest = 0;
  let failedChoice: boolean | null = null;
  let writeChain: Promise<void> = Promise.resolve();

  const set = (enabled: boolean): Promise<SlashAutoConfirmWriteResult> => {
    const requestId = ++latestRequest;
    failedChoice = null;
    if (!enabled) effectiveEnabled = false;
    publish({ enabled: effectiveEnabled, pending: true, unsavedDisable: false, failedChoice: null, requestId });
    let saved = false;
    writeChain = writeChain.then(async () => {
      try {
        if (enabled) {
          await storage.setItem(JSON.stringify({ enabled: true }));
        } else {
          try {
            await storage.setItem(JSON.stringify({ enabled: false }));
          } catch {
            await storage.removeItem();
          }
        }
        durableEnabled = enabled;
        saved = true;
      } catch {
        saved = false;
      }
      if (requestId === latestRequest) {
        effectiveEnabled = saved ? enabled : enabled && durableEnabled;
        failedChoice = saved ? null : enabled;
        publish({
          enabled: effectiveEnabled,
          pending: false,
          unsavedDisable: !saved && !enabled && durableEnabled,
          failedChoice,
          requestId,
        });
      }
    });
    return writeChain.then(() => ({ saved: requestId !== latestRequest || saved, requestId }));
  };

  const retry = (requestId: number): Promise<SlashAutoConfirmWriteResult> => {
    if (requestId !== latestRequest || failedChoice === null) {
      return Promise.resolve({ saved: true, requestId: latestRequest });
    }
    return set(failedChoice);
  };

  return { set, retry };
}
