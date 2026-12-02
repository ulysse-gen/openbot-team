import { Button, Folder } from "@openbot/ui";
import { AgentAvatar } from "@openbot/ui/features/agents/AgentAvatar";
import { useText } from "@openbot/ui/text";
import { createSignal, For, onSettled, Show } from "solid-js";
import { useAuth } from "../account/account-context";
import { useAgents } from "../agents/agents-context";
import { readTeamSetup, type TeamProject, teamSetupKey, watchTeamSetup } from "./team-setup-storage";

export function TeamSidebarProjects(props: { serverId: string; openAgent: (id: string) => void }) {
  const { signedInAccount } = useAuth();
  const key = () => teamSetupKey(signedInAccount()?.id ?? "signed-out");
  return (
    <Show when={key()} keyed>
      {(storageKey) => <ProjectMenu storageKey={storageKey} serverId={props.serverId} openAgent={props.openAgent} />}
    </Show>
  );
}

function ProjectMenu(props: { storageKey: string; serverId: string; openAgent: (id: string) => void }) {
  const { t } = useText();
  const { agentList } = useAgents();
  const [projects, setProjects] = createSignal<TeamProject[]>([]);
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
    <Show when={visibleProjects().length > 0}>
      <section class="sidebar-chat-group sidebar-section sidebar-projects" aria-label={t("app.team.setup.projects")}>
        <h2 class="sidebar-section-name">{t("app.team.setup.projects")}</h2>
        <For each={visibleProjects()}>
          {(project) => (
            <details>
              <summary>
                <Folder aria-hidden="true" />
                <span>{project.name}</span>
              </summary>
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
                            class="team-sidebar-agent"
                            size="sm"
                            onClick={() => props.openAgent(member.agentId)}
                          >
                            <AgentAvatar agent={agent()} motion="idle" />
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
      </section>
    </Show>
  );
}
