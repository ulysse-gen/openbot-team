import type { AgentEvent } from "@openbot/contracts/ipc";
import { SlidingTabs } from "@openbot/ui";
import type { AgentProfile } from "@openbot/ui/data";
import { AgentAvatar } from "@openbot/ui/features/agents/AgentAvatar";
import { PageHeader } from "@openbot/ui/features/window/PageHeader";
import { useText } from "@openbot/ui/text";
import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { useNavigation } from "../../navigation";
import { useTeamOverviewAllServers } from "../../team-overview-all-servers-preference";
import { useAgentTasks } from "../agent-tasks/agent-tasks-context";
import { createAgentActivity } from "../agents/agent-activity";
import { useAgents } from "../agents/agents-context";
import { agentsPort } from "../agents/agents-port";
import { useChannels } from "../channels/channels-context";
import { serverRoleCanAdminister } from "../servers/server-capabilities";
import { useServers } from "../servers/servers-context";
import { useSidebar } from "../sidebar/sidebar-context";
import { createPageHeaderFrame } from "../window/page-header-frame";
import { useWindowPage } from "../window/window-page-context";
import { TeamGraph } from "./TeamGraph";
import { TeamSetupView } from "./TeamSetupView";
import {
  emptyTeamOverviewServerData,
  loadTeamOverviewServer,
  type TeamOverviewAgentStatus,
  type TeamOverviewServerData,
  type TeamOverviewServerDescriptor,
  teamOverviewRuntimeStates,
} from "./team-overview-data";
import {
  type TeamOverviewColumn,
  teamAgentStatus,
  teamOverviewColumns,
  teamOverviewCounts,
} from "./team-overview-model";

type TeamSection = "graph" | "projects" | "presets" | "activity";

export function TeamOverview() {
  const { t } = useText();
  const windowPage = useWindowPage();
  const frame = createPageHeaderFrame();
  const { activeServer, activeServerSupportsCapability } = useServers();
  const { selectAgent } = useNavigation();
  const channels = useChannels();
  const [section, setSection] = createSignal<TeamSection>(() => {
    const target = windowPage.teamTarget();
    return target?.kind === "preset" ? "presets" : target ? "projects" : "graph";
  });
  function newProject(): void {
    windowPage.openTeam({ kind: "new" });
    setSection("projects");
  }
  return (
    <Show
      when={activeServerSupportsCapability("team-organization-v1")}
      fallback={<p role="status">{t("error.team.teamOrganizationUnsupported")}</p>}
    >
      <Show
        when={serverRoleCanAdminister(activeServer())}
        fallback={<p role="status">{t("app.team.setup.adminOnly")}</p>}
      >
        <section class="team-page" aria-labelledby="team-page-title">
          <PageHeader
            title={t("app.team.title")}
            headingId="team-page-title"
            hostName={activeServer()?.name}
            onBack={windowPage.showAgents}
            frame={frame()}
          />
          <SlidingTabs.Root
            class="team-page-body"
            value={section()}
            onChange={(value) => {
              if (value === "graph" || value === "projects" || value === "presets" || value === "activity")
                setSection(value);
            }}
          >
            <div class="team-page-toolbar">
              <SlidingTabs.List aria-label={t("app.team.title")}>
                <SlidingTabs.Trigger value="graph">{t("app.team.graph.title")}</SlidingTabs.Trigger>
                <SlidingTabs.Trigger value="projects">{t("app.team.setup.projects")}</SlidingTabs.Trigger>
                <SlidingTabs.Trigger value="presets">{t("app.team.setup.globalPresets")}</SlidingTabs.Trigger>
                <SlidingTabs.Trigger value="activity">{t("app.team.activity")}</SlidingTabs.Trigger>
              </SlidingTabs.List>
            </div>
            <SlidingTabs.ContentSlot class="team-page-panels">
              <SlidingTabs.Content value="graph" class="team-page-panel">
                <Show when={section() === "graph"}>
                  <TeamGraph
                    openProject={(projectId) => {
                      windowPage.openTeam({ kind: "project", projectId });
                      setSection("projects");
                    }}
                    openAgent={(id) => void selectAgent(id)}
                    openChannel={(id) => {
                      windowPage.showAgents();
                      void channels.open(id);
                    }}
                    openPresets={() => setSection("presets")}
                    newProject={newProject}
                  />
                </Show>
              </SlidingTabs.Content>
              <SlidingTabs.Content value="projects" class="team-page-panel">
                <Show when={section() === "projects"}>
                  <TeamSetupView section="projects" />
                </Show>
              </SlidingTabs.Content>
              <SlidingTabs.Content value="presets" class="team-page-panel">
                <Show when={section() === "presets"}>
                  <TeamSetupView section="presets" />
                </Show>
              </SlidingTabs.Content>
              <SlidingTabs.Content value="activity" class="team-page-panel">
                <Show when={section() === "activity"}>
                  <TeamActivity />
                </Show>
              </SlidingTabs.Content>
            </SlidingTabs.ContentSlot>
          </SlidingTabs.Root>
        </section>
      </Show>
    </Show>
  );
}

function TeamActivity() {
  const { t } = useText();
  const { agentList } = useAgents();
  const { sidebarLayout } = useSidebar();
  const channels = useChannels();
  const agentTasks = useAgentTasks();
  const { servers } = useServers();
  const { agentStates } = createAgentActivity();
  const allServers = useTeamOverviewAllServers();

  const [serverData, setServerData] = createSignal<Record<string, TeamOverviewServerData>>({});
  const serverSource = createMemo(() => {
    if (!allServers()) return null;
    return servers().map(({ id, name, kind, state, active }) => ({ id, name, kind, state, active }));
  });
  let loadGeneration = 0;
  const serverReloads = new Map<string, number>();
  const runtimeRefreshes = new Map<string, number>();
  const runtimeDataRevisions = new Map<string, number>();

  function updateServerData(serverId: string, update: Partial<TeamOverviewServerData>): void {
    setServerData((current) => {
      const previous = current[serverId];
      return previous ? { ...current, [serverId]: { ...previous, ...update } } : current;
    });
  }

  function reloadServer(server: TeamOverviewServerDescriptor, generation: number): void {
    const request = (serverReloads.get(server.id) ?? 0) + 1;
    serverReloads.set(server.id, request);
    const runtimeRevision = runtimeDataRevisions.get(server.id) ?? 0;
    void loadTeamOverviewServer(server).then((data) => {
      if (generation !== loadGeneration || serverReloads.get(server.id) !== request) return;
      const current = serverData()[server.id];
      const next =
        current && runtimeDataRevisions.get(server.id) !== runtimeRevision
          ? {
              ...data,
              runtimeSnapshot: current.runtimeSnapshot,
              agentStatuses: teamOverviewRuntimeStates(
                current.runtimeSnapshot,
                data.agents.map(({ id }) => id),
              ),
            }
          : data;
      setServerData((currentData) => ({ ...currentData, [server.id]: next }));
    });
  }

  createEffect(serverSource, (source) => {
    const generation = ++loadGeneration;
    if (!source) {
      setServerData({});
      return;
    }
    setServerData(Object.fromEntries(source.map((server) => [server.id, emptyTeamOverviewServerData(server)])));
    for (const server of source) reloadServer(server, generation);
    return () => {
      if (loadGeneration === generation) loadGeneration += 1;
    };
  });

  async function refreshRuntime(serverId: string): Promise<void> {
    const current = serverData()[serverId];
    if (!current) return;
    const request = (runtimeRefreshes.get(serverId) ?? 0) + 1;
    runtimeRefreshes.set(serverId, request);
    try {
      const snapshot = await agentsPort().agent.getRuntimeSnapshot(serverId);
      if (runtimeRefreshes.get(serverId) !== request) return;
      const agents = serverData()[serverId]?.agents ?? current.agents;
      runtimeDataRevisions.set(serverId, (runtimeDataRevisions.get(serverId) ?? 0) + 1);
      updateServerData(serverId, {
        runtimeSnapshot: snapshot,
        agentStatuses: teamOverviewRuntimeStates(
          snapshot,
          agents.map(({ id }) => id),
        ),
      });
    } catch {
      // Keep the last known status when a server cannot answer a refresh.
    }
  }

  async function refreshChannels(serverId: string): Promise<void> {
    try {
      const listed = await agentsPort().agent.listChannels(serverId);
      updateServerData(serverId, { channelCount: listed.filter((channel) => !channel.archived).length });
    } catch {
      updateServerData(serverId, { channelCount: null });
    }
  }

  function receiveScopedEvent(serverId: string, event: AgentEvent): void {
    if (!allServers() || !serverData()[serverId]) return;

    switch (event.type) {
      case "agents-changed": {
        const server = serverSource()?.find((candidate) => candidate.id === serverId);
        if (server) reloadServer(server, loadGeneration);
        return;
      }
      case "sidebar-layout-changed":
        updateServerData(serverId, { layout: event.layout });
        return;
      case "channels-changed":
        void refreshChannels(serverId);
        return;
      case "agent-tasks-changed": {
        const taskCount = event.snapshot.tasks.filter((task) => task.state !== "closed").length;
        setServerData((current) => {
          const previous = current[serverId];
          if (!previous) return current;
          const openTasksByAgent = { ...previous.openTasksByAgent, [event.snapshot.agentId]: taskCount };
          const tasksComplete = previous.agents.every((agent) => Object.hasOwn(openTasksByAgent, agent.id));
          return {
            ...current,
            [serverId]: {
              ...previous,
              openTasksByAgent,
              tasksComplete,
              openTasks: tasksComplete
                ? Object.values(openTasksByAgent).reduce((total, count) => total + count, 0)
                : null,
            },
          };
        });
        void refreshRuntime(serverId);
        return;
      }
      case "runtime-snapshot": {
        const agents = serverData()[serverId]?.agents ?? [];
        runtimeRefreshes.set(serverId, (runtimeRefreshes.get(serverId) ?? 0) + 1);
        runtimeDataRevisions.set(serverId, (runtimeDataRevisions.get(serverId) ?? 0) + 1);
        updateServerData(serverId, {
          runtimeSnapshot: event.snapshot,
          agentStatuses: teamOverviewRuntimeStates(
            event.snapshot,
            agents.map(({ id }) => id),
          ),
        });
        return;
      }
      case "turn-started":
      case "turn-completed":
      case "thread-turn-completed":
      case "queue-changed":
      case "queue-invalidated":
      case "waits-changed":
      case "prompt":
      case "agent-input-resolved":
      case "browser-takeover-requested":
      case "browser-takeover-resolved":
      case "approval":
      case "usage-limit-reached":
        void refreshRuntime(serverId);
        return;
      default:
        return;
    }
  }

  onSettled(() => agentsPort().agent.onScopedEvent(({ serverId, event }) => receiveScopedEvent(serverId, event)));

  const agents = createMemo(() => agentList());
  const columns = createMemo(() => teamOverviewColumns(agents(), sidebarLayout()));
  const openTasksOf = (agentId: string) =>
    agentTasks.snapshot(agentId)?.tasks.filter((task) => task.state !== "closed").length ?? 0;
  const activeCounts = createMemo(() => {
    const list = agents();
    return teamOverviewCounts({
      agents: list,
      states: agentStates(),
      channelCount: channels.state.channels.filter((channel) => !channel.archived).length,
      openTasks: list.reduce((total, agent) => total + openTasksOf(agent.id), 0),
    });
  });
  const serverViews = createMemo(() =>
    (serverSource() ?? []).map((server) => ({
      server,
      data: serverData()[server.id] ?? emptyTeamOverviewServerData(server),
    })),
  );
  const allServerCounts = createMemo(() => {
    let agents = 0;
    let working = 0;
    let waiting = 0;
    let channels = 0;
    let openTasks = 0;
    for (const { data } of serverViews()) {
      if (data.status !== "ready") continue;
      agents += data.agents.length;
      if (data.channelCount !== null) channels += data.channelCount;
      if (data.openTasks !== null) openTasks += data.openTasks;
      for (const agent of data.agents) {
        const status = data.agentStatuses[agent.id];
        if (status === "working") working += 1;
        else if (status === "waiting") waiting += 1;
      }
    }
    return { agents, working, waiting, channels, openTasks };
  });
  const counts = createMemo(() => (allServers() ? allServerCounts() : activeCounts()));
  const partialData = createMemo(() =>
    serverViews().some(
      ({ data }) =>
        data.status !== "ready" ||
        data.channelCount === null ||
        data.openTasks === null ||
        Object.values(data.agentStatuses).some((status) => status === "unknown"),
    ),
  );
  const stats = createMemo(() => {
    const value = counts();
    return [
      { label: t("app.team.stat.agents"), value: value.agents },
      { label: t("app.team.stat.working"), value: value.working },
      { label: t("app.team.stat.waiting"), value: value.waiting },
      { label: t("app.team.stat.channels"), value: value.channels },
      { label: t("app.team.stat.openTasks"), value: value.openTasks },
    ];
  });
  const stateLabel = (status: TeamOverviewAgentStatus) => {
    if (status === "working") return t("app.team.state.working");
    if (status === "waiting") return t("app.team.state.waiting");
    if (status === "unknown") return t("app.team.state.unknown");
    return t("app.team.state.idle");
  };
  const serverStatusLabel = (server: TeamOverviewServerDescriptor, data: TeamOverviewServerData) => {
    if (data.status === "ready") return server.active ? t("app.team.server.selected") : t("app.team.server.online");
    if (data.status === "offline") return t("app.team.server.offline");
    if (data.status === "connecting") return t("app.team.server.connecting");
    if (data.status === "loading") return t("app.team.server.loading");
    return t("app.team.server.unavailable");
  };

  return (
    <section class="team-overview" aria-label={t("app.team.activity")}>
      <Show when={allServers()}>
        <span class="team-overview-scope">{t("app.team.scope.allServers")}</span>
      </Show>
      <dl class="team-overview-stats">
        <For each={stats()}>
          {(stat) => (
            <div class="team-overview-stat">
              <dt>{stat.label}</dt>
              <dd>{stat.value}</dd>
            </div>
          )}
        </For>
      </dl>
      <Show
        when={allServers()}
        fallback={
          <Show when={agents().length > 0} fallback={<p class="team-overview-none">{t("app.team.none")}</p>}>
            <TeamOverviewBoard
              columns={columns}
              statusOf={(agent) => teamAgentStatus(agentStates()[agent.id])}
              stateLabel={stateLabel}
            />
          </Show>
        }
      >
        <Show when={partialData()}>
          <p class="team-overview-partial-data">{t("app.team.onlineDataOnly")}</p>
        </Show>
        <For each={serverViews()}>
          {({ server, data }) => (
            <section class="team-overview-server" aria-label={server.name}>
              <header class="team-overview-server-header">
                <h2>{server.name}</h2>
                <span class="team-overview-server-state" data-server-state={data.status}>
                  {serverStatusLabel(server, data)}
                </span>
              </header>
              <Show when={data.status === "ready"}>
                <Show
                  when={data.agents.length > 0}
                  fallback={<p class="team-overview-server-message">{t("app.team.server.noAgents")}</p>}
                >
                  <TeamOverviewBoard
                    columns={() => teamOverviewColumns(data.agents, data.layout)}
                    statusOf={(agent) => data.agentStatuses[agent.id] ?? "unknown"}
                    stateLabel={stateLabel}
                  />
                </Show>
              </Show>
            </section>
          )}
        </For>
      </Show>
    </section>
  );
}

interface TeamOverviewBoardProps {
  columns: () => TeamOverviewColumn<AgentProfile>[];
  statusOf: (agent: AgentProfile) => TeamOverviewAgentStatus;
  stateLabel: (status: TeamOverviewAgentStatus) => string;
}

function TeamOverviewBoard(props: TeamOverviewBoardProps) {
  const { t } = useText();
  return (
    <div class="team-overview-board">
      <For each={props.columns()}>
        {(column) => (
          <section class="team-overview-column" aria-label={column.name ?? t("sidebar.section.unassigned")}>
            <header class="team-overview-column-header">
              <h2>{column.name ?? t("sidebar.section.unassigned")}</h2>
              <span class="team-overview-column-count">{column.agents.length}</span>
            </header>
            <ul class="team-overview-agents">
              <For
                each={column.agents}
                fallback={<li class="team-overview-column-empty">{t("app.team.column.empty")}</li>}
              >
                {(agent) => {
                  const status = () => props.statusOf(agent);
                  return (
                    <li class="team-overview-agent" data-status={status()}>
                      <AgentAvatar agent={agent} motion="idle" />
                      <span class="team-overview-agent-copy">
                        <span class="team-overview-agent-name">{agent.name}</span>
                        <Show when={agent.title}>
                          <span class="team-overview-agent-title">{agent.title}</span>
                        </Show>
                      </span>
                      <span class="team-overview-agent-state">{props.stateLabel(status())}</span>
                    </li>
                  );
                }}
              </For>
            </ul>
          </section>
        )}
      </For>
    </div>
  );
}
