import {
  ArrowDown,
  ArrowUp,
  Badge,
  BriefcaseBusiness,
  buttonVariants,
  ContextMenu,
  IconButton,
  Pencil,
  UsersRound,
} from "@openbot/ui";
import { createEffect, createMemo, createSignal, createUniqueId, For, Match, Show, Switch } from "solid-js";
import { useText } from "../../text";
import { SidebarAgentRow } from "./SidebarAgentRow";
import { SidebarChannelRow } from "./SidebarChannelRow";
import { sortByLayoutOrder } from "./sidebar-agent-order";
import { useSidebarScope } from "./sidebar-scope";
import type { SidebarProjectSummary } from "./sidebar-types";

export function sidebarProjectChatOwners(projects: readonly SidebarProjectSummary[]): Map<string, Set<string>> {
  const forest = sidebarProjectForest(projects);
  const byId = new Map(forest.map((project) => [project.id, project]));
  const parents = new Map(forest.map(({ id, parentId }) => [id, parentId]));
  const memberships = new Map<string, Set<string>>();
  for (const project of forest) {
    for (const id of project.chatIds) {
      const membership = memberships.get(id) ?? new Set<string>();
      membership.add(project.id);
      memberships.set(id, membership);
    }
  }
  const owners = new Map<string, Set<string>>();
  for (const [chatId, projectsWithChat] of memberships) {
    const deepestMemberships = new Set(projectsWithChat);
    for (const candidate of projectsWithChat) {
      for (const other of projectsWithChat) {
        if (candidate === other) continue;
        const seen = new Set<string>();
        let parentId = parents.get(other) ?? null;
        while (parentId !== null && !seen.has(parentId) && byId.has(parentId)) {
          if (parentId === candidate) {
            deepestMemberships.delete(candidate);
            break;
          }
          seen.add(parentId);
          parentId = parents.get(parentId) ?? null;
        }
      }
    }
    owners.set(chatId, deepestMemberships);
  }
  return owners;
}

function sidebarProjectForest(projects: readonly SidebarProjectSummary[]): SidebarProjectSummary[] {
  const unique = projects.filter((project, index) => projects.findIndex((entry) => entry.id === project.id) === index);
  const ids = new Set(unique.map(({ id }) => id));
  const parents = new Map(
    unique.map(({ id, parentId }) => [id, parentId && parentId !== id && ids.has(parentId) ? parentId : null]),
  );
  for (const project of unique) {
    const path: string[] = [];
    const position = new Map<string, number>();
    let cursor: string | null = project.id;
    while (cursor !== null) {
      const previous = position.get(cursor);
      if (previous !== undefined) {
        const cycleRoot = path[previous];
        if (cycleRoot) parents.set(cycleRoot, null);
        break;
      }
      position.set(cursor, path.length);
      path.push(cursor);
      cursor = parents.get(cursor) ?? null;
    }
  }
  return unique.map((project) => ({ ...project, parentId: parents.get(project.id) ?? null }));
}

export function SidebarProjectGroups(props: { folderId: string | null; depth?: number }) {
  const sidebar = useSidebarScope();
  const projects = createMemo(() => sidebarProjectForest(sidebar.props.projectMenu?.projects() ?? []));
  const owners = createMemo(() => sidebarProjectChatOwners(projects()));
  const orderProjects = (items: SidebarProjectSummary[]) => {
    const order = sidebar.props.chatOrder ?? "manual";
    if (order === "manual") return items;
    const projectIds = (root: SidebarProjectSummary) => {
      const descendants = new Set([root.id]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const project of projects()) {
          if (project.parentId && descendants.has(project.parentId) && !descendants.has(project.id)) {
            descendants.add(project.id);
            changed = true;
          }
        }
      }
      return [
        ...new Set([...descendants].flatMap((id) => projects().find((project) => project.id === id)?.chatIds ?? [])),
      ];
    };
    const unread = (root: SidebarProjectSummary) =>
      projectIds(root).reduce((count, id) => {
        const state = sidebar.props.agentStates[id];
        const channelUnread = sidebar.props.channels?.find((channel) => channel.id === id)?.unreadCount ?? 0;
        return count + (state?.kind === "unread" ? state.count : 0) + channelUnread;
      }, 0);
    const recent = (root: SidebarProjectSummary) =>
      Math.max(
        0,
        ...projectIds(root).map((id) => {
          const agentTime = Date.parse(sidebar.props.agents.find((agent) => agent.id === id)?.updatedAt ?? "") || 0;
          const channelTime =
            Date.parse(sidebar.props.channels?.find((channel) => channel.id === id)?.lastMessage?.at ?? "") || 0;
          return Math.max(agentTime, channelTime);
        }),
      );
    return [...items].sort((left, right) => {
      const unreadDifference = unread(right) - unread(left);
      if (order === "recent") return recent(right) - recent(left) || left.name.localeCompare(right.name);
      if (order === "unread-group")
        return Number(unread(right) > 0) - Number(unread(left) > 0) || recent(right) - recent(left);
      if (order === "unread-first") return unreadDifference || recent(right) - recent(left);
      return 0;
    });
  };
  const roots = createMemo(() => {
    if (!sidebar.props.projectMenu?.grouped() || sidebar.listFiltered()) return [];
    const folders = sidebar.customSectionById();
    return orderProjects(
      projects().filter((project) => {
        if (project.parentId) return false;
        const folder = project.folderId && folders.has(project.folderId) ? project.folderId : null;
        return folder === props.folderId;
      }),
    );
  });
  return (
    <For each={roots().map(({ id }) => id)}>
      {(id) => (
        <Show when={roots().find((project) => project.id === id)}>
          {(root) => (
            <SidebarProjectGroup
              project={root()}
              projects={projects()}
              orderProjects={orderProjects}
              depth={props.depth ?? 0}
              owners={owners}
            />
          )}
        </Show>
      )}
    </For>
  );
}

function SidebarProjectGroup(props: {
  project: SidebarProjectSummary;
  projects: SidebarProjectSummary[];
  orderProjects: (projects: SidebarProjectSummary[]) => SidebarProjectSummary[];
  depth: number;
  owners: () => Map<string, Set<string>>;
}) {
  const sidebar = useSidebarScope();
  const { t } = useText();
  const bodyId = createUniqueId();
  const children = createMemo(() =>
    props.orderProjects(props.projects.filter(({ parentId }) => parentId === props.project.id)),
  );
  const descendants = createMemo(() => {
    const ids = new Set([props.project.id]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const project of props.projects) {
        if (project.parentId && ids.has(project.parentId) && !ids.has(project.id)) {
          ids.add(project.id);
          changed = true;
        }
      }
    }
    return ids;
  });
  const siblings = createMemo(() =>
    props.projects.filter(
      (project) => project.parentId === props.project.parentId && project.folderId === props.project.folderId,
    ),
  );
  const siblingIndex = () => siblings().findIndex(({ id }) => id === props.project.id);
  const manualOrder = () =>
    (sidebar.props.chatOrder ?? "manual") === "manual" && Boolean(sidebar.props.projectMenu?.moveProject);
  const canDragReorder = () => manualOrder() && !sidebar.props.compact;
  const [dropTarget, setDropTarget] = createSignal(false);
  const collapseId = () => `team-project:${props.project.id}`;
  const collapsed = () => sidebar.sectionIsCollapsed(collapseId());
  const visibleSubtreeChats = createMemo(() => {
    const descendantIds = descendants();
    const owners = props.owners();
    return sidebar
      .filteredChats()
      .filter(({ id }) => [...(owners.get(id) ?? [])].some((owner) => descendantIds.has(owner)));
  });
  const chatCount = () => visibleSubtreeChats().length;
  const unreadCount = () =>
    visibleSubtreeChats().reduce((count, { id }) => {
      const state = sidebar.props.agentStates[id];
      const channelUnread = sidebar.props.channels?.find(({ id: channelId }) => channelId === id)?.unreadCount ?? 0;
      return count + (state?.kind === "unread" ? state.count : 0) + channelUnread;
    }, 0);
  let lastActiveChatId = "";
  createEffect(
    () => {
      const activeChatId = sidebar.props.activeChannelId || sidebar.props.activeAgentId;
      const owners = activeChatId ? props.owners().get(activeChatId) : undefined;
      return {
        activeChatId,
        owners,
        inBranch: owners ? [...owners].some((owner) => descendants().has(owner)) : false,
        collapsed: collapsed(),
      };
    },
    (state) => {
      if (!state.activeChatId) {
        lastActiveChatId = "";
        return;
      }
      if (state.activeChatId === lastActiveChatId || !state.owners?.size) return;
      lastActiveChatId = state.activeChatId;
      if (state.inBranch && state.collapsed) sidebar.props.onToggleSection(collapseId());
    },
  );
  const chats = createMemo(() => {
    const ids = new Set(props.project.chatIds);
    const owners = props.owners();
    const visible = sidebar.filteredChats().filter(({ id }) => ids.has(id) && owners.get(id)?.has(props.project.id));
    return (sidebar.props.chatOrder ?? "manual") === "manual"
      ? sortByLayoutOrder(visible, props.project.chatIds)
      : visible;
  });
  return (
    <section
      class="sidebar-chat-group sidebar-section sidebar-folder"
      aria-label={`${t(props.project.kind === "team" ? "app.team.graph.team" : "app.team.graph.project")}: ${props.project.name}`}
      data-depth={String(props.depth)}
    >
      <header>
        <ContextMenu.Root modal={false}>
          <ContextMenu.Trigger
            as="button"
            type="button"
            class={buttonVariants({ variant: "ghost", class: "sidebar-section-toggle sidebar-project-group-toggle" })}
            title={props.project.name}
            aria-controls={bodyId}
            aria-expanded={collapsed() ? "false" : "true"}
            draggable={canDragReorder() ? "true" : "false"}
            data-project-drop-target={dropTarget() ? "" : undefined}
            onClick={() => sidebar.props.onToggleSection(collapseId())}
            onDragStart={(event) => {
              if (!canDragReorder() || !event.dataTransfer) {
                event.preventDefault();
                return;
              }
              event.stopPropagation();
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData("application/x-openbot-project", props.project.id);
            }}
            onDragOver={(event) => {
              const transfer = event.dataTransfer;
              if (!canDragReorder() || !transfer?.types.includes("application/x-openbot-project")) return;
              event.preventDefault();
              event.stopPropagation();
              transfer.dropEffect = "move";
              setDropTarget(true);
            }}
            onDragLeave={(event) => {
              event.stopPropagation();
              if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))
                setDropTarget(false);
            }}
            onDrop={(event) => {
              event.preventDefault();
              event.stopPropagation();
              setDropTarget(false);
              const transfer = event.dataTransfer;
              if (!transfer) return;
              const projectId = transfer.getData("application/x-openbot-project");
              if (!projectId || projectId === props.project.id || !canDragReorder()) return;
              const bounds = event.currentTarget.getBoundingClientRect();
              sidebar.props.projectMenu?.moveProject?.(
                projectId,
                props.project.id,
                event.clientY < bounds.top + bounds.height / 2 ? "before" : "after",
              );
            }}
            onDragEnd={() => setDropTarget(false)}
          >
            <span class="sidebar-section-name">{props.project.name}</span>
            <Show when={collapsed() && chatCount() > 0}>
              <span class="sidebar-section-count" aria-hidden="true">
                {t("sidebar.section.count", { count: chatCount() })}
              </span>
              <span class="sr-only">{t("sidebar.section.chatCount", { count: chatCount() })}</span>
            </Show>
            <span class="sidebar-folder-end">
              <Show when={collapsed() && unreadCount() > 0}>
                <Badge class="sidebar-folder-unread" variant="primary-light" aria-hidden="true">
                  {Math.min(unreadCount(), 99)}
                </Badge>
                <span class="sr-only">{t("sidebar.folder.unread", { count: unreadCount() })}</span>
              </Show>
              <Show
                when={props.project.kind === "team"}
                fallback={<BriefcaseBusiness class="sidebar-folder-icon size-4" aria-hidden="true" />}
              >
                <UsersRound class="sidebar-folder-icon size-4" aria-hidden="true" />
              </Show>
            </span>
          </ContextMenu.Trigger>
          <ContextMenu.Portal>
            <ContextMenu.Content class="agent-context-menu">
              <ContextMenu.Item onSelectAfterClose={() => sidebar.props.projectMenu?.open(props.project.id)}>
                <Pencil class="agent-context-icon size-4" aria-hidden="true" />
                <span>{t("app.team.setup.openProject")}</span>
              </ContextMenu.Item>
              <Show when={manualOrder() && siblings().length > 1}>
                <ContextMenu.Separator />
                <ContextMenu.Item
                  disabled={siblingIndex() <= 0}
                  onSelectAfterClose={() => {
                    const target = siblings()[siblingIndex() - 1];
                    if (target) sidebar.props.projectMenu?.moveProject?.(props.project.id, target.id, "before");
                  }}
                >
                  <ArrowUp class="agent-context-icon size-4" aria-hidden="true" />
                  <span>{t("app.team.setup.moveUp", { name: props.project.name })}</span>
                </ContextMenu.Item>
                <ContextMenu.Item
                  disabled={siblingIndex() < 0 || siblingIndex() >= siblings().length - 1}
                  onSelectAfterClose={() => {
                    const target = siblings()[siblingIndex() + 1];
                    if (target) sidebar.props.projectMenu?.moveProject?.(props.project.id, target.id, "after");
                  }}
                >
                  <ArrowDown class="agent-context-icon size-4" aria-hidden="true" />
                  <span>{t("app.team.setup.moveDown", { name: props.project.name })}</span>
                </ContextMenu.Item>
              </Show>
            </ContextMenu.Content>
          </ContextMenu.Portal>
        </ContextMenu.Root>
        <IconButton
          class="sidebar-project-open"
          variant="ghost"
          size="icon-xs"
          label={`${t("app.team.setup.openProject")}: ${props.project.name}`}
          onClick={() => sidebar.props.projectMenu?.open(props.project.id)}
        >
          <Pencil aria-hidden="true" />
        </IconButton>
      </header>
      <div
        class="sidebar-section-collapse"
        data-collapsed={collapsed() ? "" : undefined}
        aria-hidden={collapsed() ? "true" : undefined}
        inert={collapsed() ? true : undefined}
      >
        <div class="sidebar-section-body" id={bodyId}>
          <For each={chats()}>
            {(chat) => (
              <Switch>
                <Match when={chat.kind === "agent" ? chat.agent : undefined}>
                  {(agent) => <SidebarAgentRow agent={agent()} alternate projectId={props.project.id} />}
                </Match>
                <Match when={chat.kind === "channel" ? chat.channel : undefined}>
                  {(channel) => <SidebarChannelRow channel={channel()} alternate projectId={props.project.id} />}
                </Match>
              </Switch>
            )}
          </For>
          <For each={children().map(({ id }) => id)}>
            {(id) => (
              <Show when={children().find((entry) => entry.id === id)}>
                {(child) => (
                  <SidebarProjectGroup
                    project={child()}
                    projects={props.projects}
                    orderProjects={props.orderProjects}
                    depth={props.depth + 1}
                    owners={props.owners}
                  />
                )}
              </Show>
            )}
          </For>
        </div>
      </div>
    </section>
  );
}
