import { SIDEBAR_PEOPLE_SECTION_ID } from "@openbot/contracts/ipc";
import { Button, Pencil } from "@openbot/ui";
import { For, Match, Show, Switch } from "solid-js";
import { useText } from "../../text";
import { SidebarAgentRow } from "./SidebarAgentRow";
import { SidebarAgentSection } from "./SidebarAgentSection";
import { SidebarChannelRow } from "./SidebarChannelRow";
import { SidebarPeopleSection } from "./SidebarPeopleSection";
import { SidebarProjectGroups } from "./SidebarProjectGroups";
import { SidebarSectionDraft } from "./SidebarSectionEditor";
import { useSidebarScope } from "./sidebar-scope";

export function SidebarSectionList() {
  const { sectionChildren, listFilter, props, filteredChats } = useSidebarScope();
  const { t } = useText();
  const project = () => props.projectMenu?.projects().find(({ id }) => id === listFilter().projectId);
  return (
    <Show
      when={project()}
      fallback={
        <>
          <For each={sectionChildren(null)}>
            {(sectionId) =>
              sectionId === SIDEBAR_PEOPLE_SECTION_ID ? (
                <SidebarPeopleSection sectionId={sectionId} />
              ) : (
                <SidebarAgentSection sectionId={sectionId} depth={0} stickyLevel={0} />
              )
            }
          </For>
          <SidebarProjectGroups folderId={null} />
          <SidebarSectionDraft parentId={null} />
        </>
      }
    >
      {(selected) => (
        <section class="sidebar-chat-group sidebar-section" aria-label={selected().name}>
          <Button
            type="button"
            class="sidebar-section-toggle"
            variant="ghost"
            onClick={() => props.projectMenu?.open(selected().id)}
          >
            <span class="sidebar-section-name">{selected().name}</span>
            <Pencil class="sidebar-folder-icon size-4" aria-hidden="true" />
            <span class="sr-only">{t("app.team.setup.openProject")}</span>
          </Button>
          <div class="sidebar-section-body">
            <For each={filteredChats()}>
              {(chat) => (
                <Switch>
                  <Match when={chat.kind === "agent" ? chat.agent : undefined}>
                    {(agent) => <SidebarAgentRow agent={agent()} />}
                  </Match>
                  <Match when={chat.kind === "channel" ? chat.channel : undefined}>
                    {(channel) => <SidebarChannelRow channel={channel()} />}
                  </Match>
                </Switch>
              )}
            </For>
          </div>
        </section>
      )}
    </Show>
  );
}
