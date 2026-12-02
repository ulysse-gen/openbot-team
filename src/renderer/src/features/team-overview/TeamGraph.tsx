import {
  Bot,
  Button,
  Check,
  ChevronRight,
  ContextMenu,
  CopyPlus,
  Folder,
  Hash,
  IconButton,
  Maximize2,
  Minus,
  Plus,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  UsersRound,
} from "@openbot/ui";
import { useText } from "@openbot/ui/text";
import { createMemo, createSignal, createUniqueId, For, Show } from "solid-js";
import { useAgents } from "../agents/agents-context";
import { useChannels } from "../channels/channels-context";
import { useSidebar } from "../sidebar/sidebar-context";
import { TEAM_NODE_HEIGHT, TEAM_NODE_WIDTH, teamEdgePath, teamGraphLayout } from "./team-graph-layout";
import { canNestProject, projectTree } from "./team-project-hierarchy";
import { canReportTo, projectReportingLinks } from "./team-project-members";
import { createLocalTeamSetup } from "./team-project-menu";
import { readTeamSetup, type TeamSetup, writeTeamSetup } from "./team-setup-storage";

const NODE_ICONS = { project: Folder, team: UsersRound, agent: Bot, channel: Hash, preset: CopyPlus };
const NODE_LABELS = {
  project: "app.team.graph.project",
  team: "app.team.graph.team",
  agent: "app.team.graph.agent",
  channel: "app.team.graph.channel",
  preset: "app.team.graph.preset",
} as const;
const SORT_LABELS = {
  manual: "app.team.graph.manual",
  name: "app.team.graph.name",
  folder: "app.team.graph.folder",
} as const;
const SORT_OPTIONS = ["manual", "name", "folder"] as const;

export function TeamGraph(props: {
  openProject: (id: string) => void;
  openAgent: (id: string) => void;
  openChannel: (id: string) => void;
  openPresets: () => void;
  newProject: () => void;
}) {
  const { t, format } = useText();
  const { data, key, serverId } = createLocalTeamSetup();
  const { agentList } = useAgents();
  const channels = useChannels();
  const { sidebarLayout } = useSidebar();
  const [scale, setScale] = createSignal(1);
  const [focus, setFocus] = createSignal("team-graph-all");
  const [saveError, setSaveError] = createSignal<string | null>(null);
  const arrowId = createUniqueId();
  let viewport: HTMLDivElement | undefined;

  const agentNames = createMemo(() => new Map(agentList().map(({ id, name }) => [id, name])));
  const channelNames = createMemo(() => new Map(channels.state.channels.map(({ id, name }) => [id, name])));
  const rawProjects = () => (data()?.projects ?? []).filter((project) => project.serverId === serverId());
  const rootFolderForProject = (projectId: string): string | null => {
    const byId = new Map(rawProjects().map((project) => [project.id, project]));
    let project = byId.get(projectId);
    const visited = new Set<string>();
    while (project?.parentId && !visited.has(project.id)) {
      visited.add(project.id);
      project = byId.get(project.parentId);
    }
    return project?.folderId ?? null;
  };
  const agents = (id: string) => agentNames().get(id) ?? t("app.team.setup.unavailableAgent");
  const channel = (id: string) => channelNames().get(id) ?? t("app.team.setup.unavailableChannel");
  const preset = (id: string) =>
    data()?.globalPresets.find((entry) => entry.id === id)?.name ?? t("app.team.graph.preset");
  const sort = () => data()?.graphOrder ?? "manual";
  const folderNames = createMemo(() => {
    const sections = new Map(sidebarLayout().sections.map((entry) => [entry.id, entry]));
    return (id: string | null) => {
      const path: string[] = [];
      const visited = new Set<string>();
      let entry = id ? sections.get(id) : undefined;
      while (entry && !visited.has(entry.id)) {
        visited.add(entry.id);
        path.unshift(entry.name);
        entry = entry.parentId ? sections.get(entry.parentId) : undefined;
      }
      return path.join(" / ");
    };
  });

  const projects = createMemo(() => {
    const list = rawProjects();
    if (sort() === "name") return list.sort((a, b) => a.name.localeCompare(b.name));
    if (sort() === "folder")
      return list.sort(
        (a, b) =>
          folderNames()(rootFolderForProject(a.id)).localeCompare(folderNames()(rootFolderForProject(b.id))) ||
          a.name.localeCompare(b.name),
      );
    return list;
  });
  const graph = createMemo(() =>
    teamGraphLayout(projectTree(projects(), focus()), {
      agent: agents,
      channel,
      preset,
      folder: (id) => folderNames()(rootFolderForProject(id)),
    }),
  );

  function save(update: (setup: TeamSetup) => TeamSetup): void {
    try {
      const storageKey = key();
      writeTeamSetup(storageKey, update(readTeamSetup(storageKey)), serverId());
      setSaveError(null);
    } catch (failure) {
      setSaveError(
        failure instanceof Error && failure.message.trim() ? failure.message : t("app.team.setup.storageError"),
      );
    }
  }

  function move(id: string, direction: -1 | 1): void {
    save((setup) => {
      const list = [...setup.projects];
      const selected = list.find((project) => project.id === id);
      if (!selected) return setup;
      const sameServer = list.flatMap((project, index) =>
        project.serverId === serverId() &&
        project.parentId === selected.parentId &&
        project.folderId === selected.folderId
          ? [index]
          : [],
      );
      const at = sameServer.findIndex((index) => list[index]?.id === id);
      const from = sameServer[at];
      const to = sameServer[at + direction];
      if (from === undefined || to === undefined) return setup;
      const moved = list[from];
      const replaced = list[to];
      if (!moved || !replaced) return setup;
      list[from] = replaced;
      list[to] = moved;
      return { ...setup, projects: list };
    });
  }

  function setParent(projectId: string, parentId: string | null): void {
    save((setup) => {
      const available = setup.projects.filter((project) => project.serverId === serverId());
      if (parentId !== null && !canNestProject(available, projectId, parentId)) return setup;
      return {
        ...setup,
        projects: setup.projects.map((project) =>
          project.id === projectId
            ? { ...project, parentId, ...(parentId === null ? {} : { folderId: null }) }
            : project,
        ),
      };
    });
  }

  function setManager(projectId: string, agentId: string, managerId: string | null): void {
    save((setup) => ({
      ...setup,
      projects: setup.projects.map((project) => {
        if (project.id !== projectId || project.serverId !== serverId()) return project;
        const relationships = projectReportingLinks(project);
        if (managerId !== null && !canReportTo(relationships, agentId, managerId)) return project;
        return {
          ...project,
          members: project.members.map((member) =>
            member.agentId === agentId ? { ...member, reportsTo: managerId } : member,
          ),
          presets: project.presets.map((entry) => (entry.id === agentId ? { ...entry, reportsTo: managerId } : entry)),
          globalPresets: project.globalPresets.map((entry) =>
            entry.presetId === agentId ? { ...entry, reportsTo: managerId } : entry,
          ),
        };
      }),
    }));
  }

  function fit(): void {
    if (!viewport) return;
    setScale(
      Math.max(0.25, Math.min(1.6, viewport.clientWidth / graph().width, viewport.clientHeight / graph().height)),
    );
    viewport.scrollTo({ left: 0, top: 0 });
  }

  function siblingPosition(projectId: string): { index: number; total: number } {
    const project = projects().find((entry) => entry.id === projectId);
    if (!project) return { index: -1, total: 0 };
    const siblings = projects().filter(
      (entry) =>
        entry.serverId === project.serverId &&
        entry.parentId === project.parentId &&
        entry.folderId === project.folderId,
    );
    return { index: siblings.findIndex((entry) => entry.id === projectId), total: siblings.length };
  }

  const focusLabel = (id: string) =>
    projects().find((project) => project.id === id)?.name ?? t("app.team.setup.allProjects");
  const isGroup = (kind: string) => kind === "project" || kind === "team";
  return (
    <section class="team-graph wfn-canvas-theme" aria-label={t("app.team.graph.title")}>
      <div class="team-graph-toolbar">
        <Show when={projects().length > 1}>
          <Select<string>
            options={["team-graph-all", ...projects().map(({ id }) => id)]}
            value={projects().some(({ id }) => id === focus()) ? focus() : "team-graph-all"}
            onChange={(value) => {
              if (value) setFocus(value);
            }}
            itemComponent={(item) => <SelectItem item={item.item}>{focusLabel(item.item.rawValue)}</SelectItem>}
          >
            <SelectTrigger class="team-graph-select" size="sm" aria-label={t("app.team.graph.focus")}>
              <SelectValue<string>>{(selection) => focusLabel(selection.selectedOption())}</SelectValue>
            </SelectTrigger>
            <SelectContent />
          </Select>
        </Show>
        <Select<TeamSetup["graphOrder"]>
          options={[...SORT_OPTIONS]}
          value={sort()}
          onChange={(value) => {
            if (value) save((setup) => ({ ...setup, graphOrder: value }));
          }}
          itemComponent={(item) => <SelectItem item={item.item}>{t(SORT_LABELS[item.item.rawValue])}</SelectItem>}
        >
          <SelectTrigger class="team-graph-select" size="sm" aria-label={t("app.team.graph.order")}>
            <SelectValue<TeamSetup["graphOrder"]>>
              {(selection) => t(SORT_LABELS[selection.selectedOption()])}
            </SelectValue>
          </SelectTrigger>
          <SelectContent />
        </Select>
        <div class="team-graph-legend">
          <span>{t("app.team.graph.membership")}</span>
          <span>{t("app.team.graph.reporting")}</span>
          <span>{t("app.team.graph.nesting")}</span>
        </div>
        <p class="team-graph-edit-hint">{t("app.team.graph.editHint")}</p>
        <div class="team-graph-zoom">
          <IconButton
            size="icon-sm"
            variant="ghost"
            label={t("workflow.canvas.zoom.out")}
            disabled={scale() <= 0.25}
            onClick={() => setScale(Math.max(0.25, scale() - 0.15))}
          >
            <Minus />
          </IconButton>
          <span>{format.percent(scale())}</span>
          <IconButton
            size="icon-sm"
            variant="ghost"
            label={t("workflow.canvas.zoom.in")}
            disabled={scale() >= 1.6}
            onClick={() => setScale(Math.min(1.6, scale() + 0.15))}
          >
            <Plus />
          </IconButton>
          <IconButton size="icon-sm" variant="ghost" label={t("workflow.canvas.zoom.fit")} onClick={fit}>
            <Maximize2 />
          </IconButton>
        </div>
      </div>
      <Show when={saveError()}>
        <p role="alert">{saveError()}</p>
      </Show>
      <Show
        when={projects().length > 0}
        fallback={
          <div class="team-graph-empty">
            <Folder aria-hidden="true" />
            <p>{t("app.team.graph.empty")}</p>
            <Button type="button" onClick={props.newProject}>
              <Plus aria-hidden="true" />
              {t("app.team.setup.createProject")}
            </Button>
          </div>
        }
      >
        <section class="team-graph-viewport" ref={viewport} tabindex={0} aria-label={t("app.team.graph.canvas")}>
          <div
            class="team-graph-plane"
            style={{ width: `${graph().width}px`, height: `${graph().height}px`, zoom: scale() }}
          >
            <svg class="team-graph-edges" aria-hidden="true" width={graph().width} height={graph().height}>
              <defs>
                <marker
                  id={arrowId}
                  viewBox="0 0 8 8"
                  refX="7"
                  refY="4"
                  markerWidth="7"
                  markerHeight="7"
                  orient="auto-start-reverse"
                >
                  <path d="M1 1L7 4L1 7" fill="none" stroke="context-stroke" />
                </marker>
              </defs>
              <For each={graph().lanes}>
                {(lane) => (
                  <For each={lane.edges}>
                    {(edge) => <path data-kind={edge.kind} d={teamEdgePath(edge)} marker-end={`url(#${arrowId})`} />}
                  </For>
                )}
              </For>
            </svg>
            <For each={graph().lanes}>
              {(lane) => (
                <>
                  <div
                    class="team-graph-lane"
                    style={{ top: `${lane.top}px`, height: `${lane.height}px` }}
                    aria-hidden="true"
                  >
                    <Show when={sort() === "folder" && lane.folder}>
                      <span>{lane.folder}</span>
                    </Show>
                  </div>
                  <For each={lane.nodes}>
                    {(node) => {
                      const Icon = NODE_ICONS[node.kind];
                      const completedInstance =
                        node.kind === "agent"
                          ? lane.project.instances.find(
                              (instance) => instance.agentId === node.sourceId && instance.status === "completed",
                            )
                          : undefined;
                      const reportsToId =
                        node.kind === "agent"
                          ? lane.project.members.find(({ agentId }) => agentId === node.sourceId)?.reportsTo
                          : node.kind === "preset"
                            ? (lane.project.presets.find(({ id }) => id === node.sourceId)?.reportsTo ??
                              lane.project.globalPresets.find(({ presetId }) => presetId === node.sourceId)?.reportsTo)
                            : null;
                      const managerName = reportsToId
                        ? (agentNames().get(reportsToId) ??
                          lane.project.presets.find(({ id }) => id === reportsToId)?.name ??
                          preset(reportsToId))
                        : null;
                      const reportingText = reportsToId
                        ? t("app.team.graph.reportsToNamed", { name: managerName ?? reportsToId })
                        : t("app.team.graph.reportsToProject");
                      const assignmentCapacity =
                        node.kind === "preset"
                          ? (lane.project.presets.find(({ id }) => id === node.sourceId)?.capacity ??
                            lane.project.globalPresets.find(({ presetId }) => presetId === node.sourceId)?.capacity)
                          : undefined;
                      const capacityText =
                        assignmentCapacity === undefined
                          ? undefined
                          : t("app.team.setup.capacityValue", { count: assignmentCapacity });
                      const open = () => {
                        if (isGroup(node.kind)) props.openProject(node.sourceId);
                        else if (node.kind === "agent" && agentNames().has(node.sourceId))
                          props.openAgent(node.sourceId);
                        else if (node.kind === "channel" && channelNames().has(node.sourceId))
                          props.openChannel(node.sourceId);
                        else if (node.kind === "preset") {
                          if (data()?.globalPresets.some((preset) => preset.id === node.sourceId)) props.openPresets();
                          else props.openProject(lane.project.id);
                        }
                      };
                      return (
                        <ContextMenu.Root modal={false}>
                          <ContextMenu.Trigger
                            as="button"
                            type="button"
                            class="team-graph-node"
                            data-kind={node.kind}
                            title={`${node.label}${node.kind === "preset" && capacityText ? ` · ${capacityText}` : ""}${node.kind === "agent" || node.kind === "preset" ? ` · ${reportingText}` : ""}`}
                            aria-label={`${node.label}, ${t(NODE_LABELS[node.kind])}, ${t("app.team.graph.inProject", { name: lane.project.name })}${completedInstance ? `, ${t("app.team.graph.completedAgent")}` : ""}${node.kind === "preset" && capacityText ? `, ${capacityText}` : ""}${node.kind === "agent" || node.kind === "preset" ? `, ${reportingText}` : ""}`}
                            style={{
                              left: `${node.x}px`,
                              top: `${node.y}px`,
                              width: `${TEAM_NODE_WIDTH}px`,
                              height: `${TEAM_NODE_HEIGHT}px`,
                            }}
                            onClick={open}
                          >
                            <Icon aria-hidden="true" />
                            <span>
                              <strong>{node.label}</strong>
                              <small>
                                {completedInstance ? t("app.team.graph.completedAgent") : t(NODE_LABELS[node.kind])}
                              </small>
                              <Show when={capacityText}>{(text) => <small>{text()}</small>}</Show>
                              <Show when={node.kind === "agent" || node.kind === "preset"}>
                                <small>{reportingText}</small>
                              </Show>
                            </span>
                          </ContextMenu.Trigger>
                          <ContextMenu.Portal>
                            <ContextMenu.Content class="agent-context-menu">
                              <ContextMenu.Item onSelectAfterClose={open}>{t("common.open")}</ContextMenu.Item>
                              <Show when={node.kind === "agent" || node.kind === "preset"}>
                                <ContextMenu.Sub>
                                  <ContextMenu.SubTrigger>
                                    <span>{t("app.team.graph.setManager")}</span>
                                    <ChevronRight class="agent-context-submenu-chevron size-4" aria-hidden="true" />
                                  </ContextMenu.SubTrigger>
                                  <ContextMenu.Portal>
                                    <ContextMenu.SubContent
                                      class="ui-action-menu agent-context-menu agent-context-submenu"
                                      aria-label={t("app.team.graph.setManager")}
                                    >
                                      <ContextMenu.Item
                                        onSelectAfterClose={() => setManager(lane.project.id, node.sourceId, null)}
                                      >
                                        <Show when={reportsToId === null}>
                                          <Check class="agent-context-icon size-4" aria-hidden="true" />
                                        </Show>
                                        <span>{t("app.team.setup.projectRoot")}</span>
                                      </ContextMenu.Item>
                                      <For
                                        each={projectReportingLinks(lane.project).filter((member) =>
                                          canReportTo(
                                            projectReportingLinks(lane.project),
                                            node.sourceId,
                                            member.agentId,
                                          ),
                                        )}
                                      >
                                        {(manager) => (
                                          <ContextMenu.Item
                                            onSelectAfterClose={() =>
                                              setManager(lane.project.id, node.sourceId, manager.agentId)
                                            }
                                          >
                                            <Show when={reportsToId === manager.agentId}>
                                              <Check class="agent-context-icon size-4" aria-hidden="true" />
                                            </Show>
                                            <span>
                                              {agentNames().get(manager.agentId) ??
                                                lane.project.presets.find(({ id }) => id === manager.agentId)?.name ??
                                                preset(manager.agentId)}
                                            </span>
                                          </ContextMenu.Item>
                                        )}
                                      </For>
                                    </ContextMenu.SubContent>
                                  </ContextMenu.Portal>
                                </ContextMenu.Sub>
                              </Show>
                              <Show when={isGroup(node.kind)}>
                                <ContextMenu.Item onSelectAfterClose={() => setFocus(node.sourceId)}>
                                  {t("app.team.graph.focus")}
                                </ContextMenu.Item>
                                <ContextMenu.Sub>
                                  <ContextMenu.SubTrigger>
                                    <span>{t("app.team.setup.parentGroup")}</span>
                                    <ChevronRight class="agent-context-submenu-chevron size-4" aria-hidden="true" />
                                  </ContextMenu.SubTrigger>
                                  <ContextMenu.Portal>
                                    <ContextMenu.SubContent
                                      class="ui-action-menu agent-context-menu agent-context-submenu"
                                      aria-label={t("app.team.setup.parentGroup")}
                                    >
                                      <ContextMenu.Item onSelectAfterClose={() => setParent(node.sourceId, null)}>
                                        <Show when={lane.project.parentId === null}>
                                          <Check class="agent-context-icon size-4" aria-hidden="true" />
                                        </Show>
                                        <span>{t("app.team.setup.topLevel")}</span>
                                      </ContextMenu.Item>
                                      <For
                                        each={projects().filter((entry) =>
                                          canNestProject(projects(), node.sourceId, entry.id),
                                        )}
                                      >
                                        {(parent) => (
                                          <ContextMenu.Item
                                            onSelectAfterClose={() => setParent(node.sourceId, parent.id)}
                                          >
                                            <Show when={lane.project.parentId === parent.id}>
                                              <Check class="agent-context-icon size-4" aria-hidden="true" />
                                            </Show>
                                            <span>{parent.name}</span>
                                          </ContextMenu.Item>
                                        )}
                                      </For>
                                    </ContextMenu.SubContent>
                                  </ContextMenu.Portal>
                                </ContextMenu.Sub>
                                <Show when={sort() === "manual"}>
                                  <ContextMenu.Item
                                    disabled={siblingPosition(node.sourceId).index <= 0}
                                    onSelect={() => move(node.sourceId, -1)}
                                  >
                                    {t("app.team.graph.moveUp")}
                                  </ContextMenu.Item>
                                  <ContextMenu.Item
                                    disabled={
                                      siblingPosition(node.sourceId).index < 0 ||
                                      siblingPosition(node.sourceId).index >= siblingPosition(node.sourceId).total - 1
                                    }
                                    onSelect={() => move(node.sourceId, 1)}
                                  >
                                    {t("app.team.graph.moveDown")}
                                  </ContextMenu.Item>
                                </Show>
                              </Show>
                            </ContextMenu.Content>
                          </ContextMenu.Portal>
                        </ContextMenu.Root>
                      );
                    }}
                  </For>
                </>
              )}
            </For>
          </div>
        </section>
      </Show>
    </section>
  );
}
