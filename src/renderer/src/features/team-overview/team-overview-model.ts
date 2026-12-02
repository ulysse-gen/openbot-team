import {
  SIDEBAR_PEOPLE_SECTION_ID,
  SIDEBAR_UNASSIGNED_SECTION_ID,
  type SidebarLayoutSnapshot,
} from "@openbot/contracts/ipc";
import type { SidebarAgentState } from "@openbot/ui/features/sidebar/sidebar-types";

export interface TeamOverviewColumn<Agent extends { id: string }> {
  id: string;
  sectionName: string | null;
  agents: Agent[];
}

export interface TeamOverviewCounts {
  agents: number;
  working: number;
  waiting: number;
  channels: number;
  openTasks: number;
}

export function teamOverviewColumns<Agent extends { id: string }>(
  agents: readonly Agent[],
  layout: SidebarLayoutSnapshot,
): TeamOverviewColumn<Agent>[] {
  const names = new Map(layout.sections.map((section) => [section.id, section.name]));
  const sectionIds = layout.order.filter(
    (id) => id !== SIDEBAR_PEOPLE_SECTION_ID && id !== SIDEBAR_UNASSIGNED_SECTION_ID && names.has(id),
  );
  const manualRank = new Map(layout.agentOrder.map((agentId, index) => [agentId, index]));
  const rankOf = (agentId: string) => manualRank.get(agentId) ?? Number.MAX_SAFE_INTEGER;
  const bySection = new Map<string, Agent[]>(sectionIds.map((id) => [id, []]));
  const unassigned: Agent[] = [];
  for (const agent of agents) {
    const sectionId = layout.agentAssignments[agent.id];
    const bucket = sectionId === undefined ? undefined : bySection.get(sectionId);
    if (bucket) bucket.push(agent);
    else unassigned.push(agent);
  }
  const sorted = (list: Agent[]) => [...list].sort((left, right) => rankOf(left.id) - rankOf(right.id));
  return [
    ...sectionIds.map((id) => ({ id, sectionName: names.get(id) ?? id, agents: sorted(bySection.get(id) ?? []) })),
    { id: SIDEBAR_UNASSIGNED_SECTION_ID, sectionName: null, agents: sorted(unassigned) },
  ];
}

export function teamOverviewCounts(input: {
  agents: readonly { id: string }[];
  states: Readonly<Record<string, SidebarAgentState | undefined>>;
  channelCount: number;
  openTasks: number;
}): TeamOverviewCounts {
  let working = 0;
  let waiting = 0;
  for (const agent of input.agents) {
    const kind = input.states[agent.id]?.kind;
    if (kind === "working") working += 1;
    else if (kind === "waiting" || kind === "limited") waiting += 1;
  }
  return {
    agents: input.agents.length,
    working,
    waiting,
    channels: input.channelCount,
    openTasks: input.openTasks,
  };
}

export type TeamAgentStatus = "working" | "waiting" | "idle";

export function teamAgentStatus(state: SidebarAgentState | undefined): TeamAgentStatus {
  if (state?.kind === "working") return "working";
  if (state?.kind === "waiting" || state?.kind === "limited") return "waiting";
  return "idle";
}
