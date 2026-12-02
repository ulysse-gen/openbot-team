import { createSignal } from "solid-js";

const TEAM_OVERVIEW_ALL_SERVERS_STORAGE_KEY = "openbot:team-overview-all-servers";

let unsavedPreference: boolean | undefined;

export function readTeamOverviewAllServers(): boolean {
  if (unsavedPreference !== undefined) return unsavedPreference;
  try {
    return window.localStorage.getItem(TEAM_OVERVIEW_ALL_SERVERS_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

function writeTeamOverviewAllServers(enabled: boolean): void {
  try {
    window.localStorage.setItem(TEAM_OVERVIEW_ALL_SERVERS_STORAGE_KEY, String(enabled));
    unsavedPreference = undefined;
  } catch {
    unsavedPreference = enabled;
  }
}

const [teamOverviewAllServers, setTeamOverviewAllServersSignal] = createSignal(readTeamOverviewAllServers());

function readStorageIntoSignal(event: StorageEvent): void {
  if (event.key !== null && event.key !== TEAM_OVERVIEW_ALL_SERVERS_STORAGE_KEY) return;
  setTeamOverviewAllServersSignal(readTeamOverviewAllServers());
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", readStorageIntoSignal);
  import.meta.hot?.dispose(() => {
    window.removeEventListener("storage", readStorageIntoSignal);
  });
}

export function useTeamOverviewAllServers(): () => boolean {
  return teamOverviewAllServers;
}

export function setTeamOverviewAllServers(enabled: boolean): void {
  writeTeamOverviewAllServers(enabled);
  setTeamOverviewAllServersSignal(enabled);
}
