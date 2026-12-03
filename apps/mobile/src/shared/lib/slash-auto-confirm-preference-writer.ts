export interface SlashAutoConfirmPreference {
  enabled: boolean;
  executionEnabled: boolean;
}

export interface SlashAutoConfirmStorage {
  getItem(): string | null;
  setItem(value: string): Promise<void>;
  removeItem(): Promise<void>;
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
): (enabled: boolean) => Promise<boolean> {
  let durableEnabled = initialEnabled;
  let latestRequest = 0;
  let writeChain: Promise<void> = Promise.resolve();

  return (enabled) => {
    const request = ++latestRequest;
    publish({ enabled, executionEnabled: false });
    let result = false;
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
        result = true;
      } catch {
        result = false;
      }
      if (request === latestRequest) {
        publish({ enabled: result ? enabled : durableEnabled, executionEnabled: result && enabled });
      }
    });
    return writeChain.then(() => request !== latestRequest || result);
  };
}
