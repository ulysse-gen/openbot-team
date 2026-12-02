import { ArrowDown, ArrowUp, Check, ChevronRight, ContextMenu, Folder } from "@openbot/ui";
import { For, Show } from "solid-js";
import { useText } from "../../text";
import { useSidebarScope } from "./sidebar-scope";

export function SidebarProjectSubmenu(props: {
  kind: "agent" | "channel";
  id: string;
  projectId?: string | undefined;
}) {
  const sidebar = useSidebarScope();
  const { t } = useText();
  const entries = () => sidebar.props.projectMenu?.entries(props) ?? [];
  const active = () => {
    const id = props.projectId ?? sidebar.listFilter().projectId;
    if ((sidebar.props.chatOrder ?? "manual") !== "manual") return undefined;
    return entries().find((project) => project.id === id && project.included);
  };
  return (
    <Show when={entries().length}>
      <ContextMenu.Sub>
        <ContextMenu.SubTrigger>
          <Folder class="agent-context-icon size-4" aria-hidden="true" />
          <span>{t("app.team.setup.assignProject")}</span>
          <ChevronRight class="agent-context-submenu-chevron size-4" aria-hidden="true" />
        </ContextMenu.SubTrigger>
        <ContextMenu.Portal>
          <ContextMenu.SubContent
            class="ui-action-menu agent-context-menu agent-context-submenu"
            aria-label={t("app.team.setup.assignProject")}
          >
            <For each={entries()}>
              {(project) => (
                <ContextMenu.Item onSelect={() => sidebar.props.projectMenu?.toggle(project.id, props)}>
                  <Show
                    when={project.included}
                    fallback={<Folder class="agent-context-icon size-4" aria-hidden="true" />}
                  >
                    <Check class="agent-context-icon size-4" aria-hidden="true" />
                  </Show>
                  <span>{project.name}</span>
                  <span class="sr-only">
                    {t(project.included ? "app.team.setup.removeMembership" : "app.team.setup.addMembership")}
                  </span>
                </ContextMenu.Item>
              )}
            </For>
            <Show when={active()}>
              {(project) => (
                <>
                  <ContextMenu.Separator />
                  <ContextMenu.Item onSelect={() => sidebar.props.projectMenu?.move(project().id, props.id, -1)}>
                    <ArrowUp class="agent-context-icon size-4" aria-hidden="true" />
                    <span>{t("app.team.setup.moveMemberUp")}</span>
                  </ContextMenu.Item>
                  <ContextMenu.Item onSelect={() => sidebar.props.projectMenu?.move(project().id, props.id, 1)}>
                    <ArrowDown class="agent-context-icon size-4" aria-hidden="true" />
                    <span>{t("app.team.setup.moveMemberDown")}</span>
                  </ContextMenu.Item>
                </>
              )}
            </Show>
          </ContextMenu.SubContent>
        </ContextMenu.Portal>
      </ContextMenu.Sub>
    </Show>
  );
}
