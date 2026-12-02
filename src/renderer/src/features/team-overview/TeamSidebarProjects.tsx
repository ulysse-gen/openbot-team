import { Button, buttonVariants, Popover } from "@openbot/ui";
import { useText } from "@openbot/ui/text";
import { createSignal, For, onSettled, Show } from "solid-js";
import { useAuth } from "../account/account-context";
import { useAgents } from "../agents/agents-context";
import { readTeamSetup, type TeamProject, teamSetupKey, watchTeamSetup } from "./team-setup-storage";

export function TeamSidebarProjects(props: {
  serverId: string;
  openTeam: () => void;
  openAgent: (id: string) => void;
}) {
  const { signedInAccount } = useAuth();
  const key = () => teamSetupKey(signedInAccount()?.id ?? "signed-out");
  return (
    <Show when={key()} keyed>
      {(storageKey) => (
        <ProjectMenu
          storageKey={storageKey}
          serverId={props.serverId}
          openTeam={props.openTeam}
          openAgent={props.openAgent}
        />
      )}
    </Show>
  );
}

function ProjectMenu(props: {
  storageKey: string;
  serverId: string;
  openTeam: () => void;
  openAgent: (id: string) => void;
}) {
  const { t } = useText();
  const { agentList } = useAgents();
  const [projects, setProjects] = createSignal<TeamProject[]>([]);
  const [open, setOpen] = createSignal(false);
  const visibleProjects = () => projects().filter((project) => project.serverId === props.serverId);

  onSettled(() => {
    function refresh(): void {
      try {
        setProjects(readTeamSetup(props.storageKey).projects);
      } catch {
        setProjects([]);
      }
    }
    refresh();
    return watchTeamSetup(props.storageKey, refresh);
  });

  return (
    <Popover.Root open={open()} onOpenChange={setOpen} placement="bottom-start" modal={false}>
      <Popover.Trigger class={buttonVariants({ variant: "ghost", size: "sm", class: "no-drag team-sidebar-trigger" })}>
        {t("app.team.setup.projects")}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content class="ui-action-menu team-sidebar-projects">
          <Popover.Title class="sr-only">{t("app.team.setup.projects")}</Popover.Title>
          <For each={visibleProjects()}>
            {(project) => (
              <details>
                <summary>{project.name}</summary>
                <ul class="team-setup-list">
                  <For each={project.members} fallback={<li>{t("app.team.setup.noMembers")}</li>}>
                    {(member) => (
                      <Show
                        when={agentList().find((agent) => agent.id === member.agentId)}
                        fallback={<li>{t("app.team.setup.unavailableAgent")}</li>}
                      >
                        {(agent) => (
                          <li>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => {
                                setOpen(false);
                                props.openAgent(member.agentId);
                              }}
                            >
                              {agent().name}
                            </Button>
                          </li>
                        )}
                      </Show>
                    )}
                  </For>
                </ul>
              </details>
            )}
          </For>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => {
              setOpen(false);
              props.openTeam();
            }}
          >
            {t("app.team.setup.title")}
          </Button>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
