import { buttonVariants, ContextMenu, Folder, FolderOpen, Pencil, UsersRound } from "@openbot/ui";
import { createMemo, createSignal, createUniqueId, For, Match, Show, Switch } from "solid-js";
import { useText } from "../../text";
import { SidebarAgentRow } from "./SidebarAgentRow";
import { SidebarChannelRow } from "./SidebarChannelRow";
import { sortByLayoutOrder } from "./sidebar-agent-order";
import { useSidebarScope } from "./sidebar-scope";
import type { SidebarProjectSummary } from "./sidebar-types";

export function SidebarProjectGroups(props: { folderId: string | null; depth?: number }) {
  const sidebar = useSidebarScope();
  const roots = createMemo(() => {
    if (!sidebar.props.projectMenu?.grouped() || sidebar.listFiltered()) return [];
    const folders = sidebar.customSectionById();
    const projects = sidebar.props.projectMenu.projects();
    const ids = new Set(projects.map((project) => project.id));
    return projects.filter((project) => {
      if (project.parentId && ids.has(project.parentId)) return false;
      const folder = project.folderId && folders.has(project.folderId) ? project.folderId : null;
      return folder === props.folderId;
    });
  });
  return (
    <For each={roots().map(({ id }) => id)}>
      {(id) => (
        <Show when={roots().find((project) => project.id === id)}>
          {(root) => <SidebarProjectGroup project={root()} depth={props.depth ?? 0} parents={[]} />}
        </Show>
      )}
    </For>
  );
}

function SidebarProjectGroup(props: { project: SidebarProjectSummary; depth: number; parents: string[] }) {
  const sidebar = useSidebarScope();
  const { t } = useText();
  const [expanded, setExpanded] = createSignal(false);
  const bodyId = createUniqueId();
  const children = createMemo(() =>
    (sidebar.props.projectMenu?.projects() ?? []).filter(
      ({ id, parentId }) => parentId === props.project.id && id !== props.project.id && !props.parents.includes(id),
    ),
  );
  const chats = createMemo(() => {
    const ids = new Set(props.project.chatIds);
    const visible = sidebar.filteredChats().filter(({ id }) => ids.has(id));
    return (sidebar.props.chatOrder ?? "manual") === "manual"
      ? sortByLayoutOrder(visible, props.project.chatIds)
      : visible;
  });
  return (
    <section
      class="sidebar-chat-group sidebar-section sidebar-folder"
      aria-label={props.project.name}
      data-depth={String(props.depth)}
    >
      <header>
        <ContextMenu.Root modal={false}>
          <ContextMenu.Trigger
            as="button"
            type="button"
            class={buttonVariants({ variant: "ghost", class: "sidebar-section-toggle" })}
            aria-controls={bodyId}
            aria-expanded={expanded() ? "true" : "false"}
            onClick={() => setExpanded(!expanded())}
          >
            <span class="sidebar-section-name">{props.project.name}</span>
            <span class="sidebar-folder-end">
              <Show
                when={props.project.kind === "team"}
                fallback={
                  <Show when={expanded()} fallback={<Folder class="sidebar-folder-icon size-4" aria-hidden="true" />}>
                    <FolderOpen class="sidebar-folder-icon size-4" aria-hidden="true" />
                  </Show>
                }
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
            </ContextMenu.Content>
          </ContextMenu.Portal>
        </ContextMenu.Root>
      </header>
      <div
        class="sidebar-section-collapse"
        data-collapsed={expanded() ? undefined : ""}
        inert={expanded() ? undefined : true}
      >
        <div class="sidebar-section-body" id={bodyId}>
          <Show when={expanded()}>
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
                      depth={props.depth + 1}
                      parents={[...props.parents, props.project.id]}
                    />
                  )}
                </Show>
              )}
            </For>
          </Show>
        </div>
      </div>
    </section>
  );
}
