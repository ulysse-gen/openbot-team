import type { AgentRuntimeSnapshot, ServerSummary, SidebarLayoutSnapshot } from "@openbot/contracts/ipc";
import type { AgentProfile } from "@openbot/ui/data";
import { toAgentProfile } from "../../app-message-projection";
import { agentsPort } from "../agents/agents-port";

export type TeamOverviewAgentStatus = "working" | "waiting" | "idle" | "unknown";
export type TeamOverviewServerLoadState = "loading" | "ready" | "offline" | "connecting" | "unavailable";

export type TeamOverviewServerDescriptor = Pick<ServerSummary, "id" | "name" | "kind" | "state" | "active">;

export interface TeamOverviewServerData {
  status: TeamOverviewServerLoadState;
  agents: AgentProfile[];
  layout: SidebarLayoutSnapshot;
  runtimeSnapshot: AgentRuntimeSnapshot | null;
  agentStatuses: Record<string, TeamOverviewAgentStatus>;
  channelCount: number | null;
  openTasks: number | null;
  openTasksByAgent: Record<string, number>;
  tasksComplete: boolean;
}

const EMPTY_LAYOUT: SidebarLayoutSnapshot = {
  revision: 0,
  sections: [],
  order: ["people", "unassigned"],
  agentAssignments: {},
  agentOrder: [],
};

export function emptyTeamOverviewServerData(server: TeamOverviewServerDescriptor): TeamOverviewServerData {
  const status: TeamOverviewServerLoadState =
    server.state === "offline"
      ? "offline"
      : server.state === "connecting"
        ? "connecting"
        : server.state === "online"
          ? "loading"
          : "unavailable";
  return {
    status,
    agents: [],
    layout: EMPTY_LAYOUT,
    runtimeSnapshot: null,
    agentStatuses: {},
    channelCount: null,
    openTasks: null,
    openTasksByAgent: {},
    tasksComplete: false,
  };
}

export async function loadTeamOverviewServer(server: TeamOverviewServerDescriptor): Promise<TeamOverviewServerData> {
  const empty = emptyTeamOverviewServerData(server);
  if (empty.status !== "loading") return empty;

  const agent = agentsPort().agent;
  try {
    const [storedAgents, layout, channels, runtimeSnapshot] = await Promise.all([
      agent.listAgents(server.id),
      agent.getSidebarLayout(server.id).catch(() => EMPTY_LAYOUT),
      agent.listChannels(server.id).catch(() => null),
      agent.getRuntimeSnapshot(server.id).catch(() => null),
    ]);
    const agents = storedAgents.map(toAgentProfile);
    const taskSnapshots = await Promise.all(agents.map(({ id }) => agent.listTasks(id, server.id).catch(() => null)));
    const tasksComplete = taskSnapshots.every((snapshot) => snapshot !== null);
    const openTasksByAgent = Object.fromEntries(
      taskSnapshots.flatMap((snapshot) =>
        snapshot === null ? [] : [[snapshot.agentId, snapshot.tasks.filter((task) => task.state !== "closed").length]],
      ),
    );
    return {
      status: "ready",
      agents,
      layout,
      runtimeSnapshot,
      agentStatuses: teamOverviewRuntimeStates(
        runtimeSnapshot,
        agents.map(({ id }) => id),
      ),
      channelCount: channels?.filter((channel) => !channel.archived).length ?? null,
      openTasks: tasksComplete ? Object.values(openTasksByAgent).reduce((total, count) => total + count, 0) : null,
      openTasksByAgent,
      tasksComplete,
    };
  } catch {
    return { ...empty, status: "unavailable" };
  }
}

export function teamOverviewRuntimeStates(
  snapshot: AgentRuntimeSnapshot | null,
  agentIds: readonly string[],
): Record<string, TeamOverviewAgentStatus> {
  return Object.fromEntries(
    agentIds.map((agentId) => [agentId, snapshot ? teamOverviewRuntimeStatus(snapshot, agentId) : "unknown"]),
  );
}

export function teamOverviewRuntimeStatus(
  snapshot: AgentRuntimeSnapshot,
  agentId: string,
): "working" | "waiting" | "idle" {
  if (
    snapshot.pendingPrompts.some((prompt) => prompt.agentId === agentId) ||
    snapshot.pendingApprovals.some((approval) => approval.agentId === agentId) ||
    snapshot.pendingBrowserTakeovers.some((request) => request.agentId === agentId) ||
    snapshot.usageLimits?.some((limit) => limit.agentId === agentId)
  )
    return "waiting";

  if (
    snapshot.activeTurns.some((turn) => turn.agentId === agentId) ||
    snapshot.work.some((work) => work.agentId === agentId && work.status !== "failed") ||
    snapshot.subagentTurns?.some((turn) => turn.agentId === agentId) ||
    snapshot.backgroundWork?.some((work) => work.agentId === agentId)
  )
    return "working";

  return "idle";
}
