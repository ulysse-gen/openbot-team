import { ArrowDown, ArrowUp, Button, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@openbot/ui";
import { useText } from "@openbot/ui/text";
import { createMemo, createSignal, For, Show } from "solid-js";
import { useAgents } from "../agents/agents-context";
import {
  canReportTo,
  moveProjectMember,
  type ProjectChartNode,
  type ProjectMember,
  projectChart,
} from "./team-project-members";

const PROJECT_ROOT = "project-root";

export function TeamProjectMembers(props: {
  members: ProjectMember[];
  managers: { id: string; name: string }[];
  relationships: ProjectMember[];
  save: (update: (members: ProjectMember[]) => ProjectMember[]) => boolean;
  remove: (agentId: string) => boolean;
}) {
  const { t } = useText();
  const { agentList } = useAgents();
  const [pickedAgent, setPickedAgent] = createSignal<string>();
  const agentNames = createMemo(() => new Map(agentList().map(({ id, name }) => [id, name])));
  const agentName = (id: string) => agentNames().get(id) ?? t("app.team.setup.unavailableAgent");
  const available = createMemo(() =>
    agentList()
      .filter(({ id }) => !props.members.some((member) => member.agentId === id))
      .map(({ id }) => id),
  );
  const chart = createMemo(() => projectChart(props.relationships));
  const reportingName = (id: string) => props.managers.find((manager) => manager.id === id)?.name ?? agentName(id);

  function addMember(): void {
    const agentId = pickedAgent();
    if (!agentId || !available().includes(agentId)) return;
    if (
      props.save((members) =>
        members.some((member) => member.agentId === agentId) ? members : [...members, { agentId, reportsTo: null }],
      )
    )
      setPickedAgent(undefined);
  }

  function setManager(agentId: string, managerId: string): void {
    props.save((members) => {
      if (managerId !== PROJECT_ROOT && !canReportTo(props.relationships, agentId, managerId)) return members;
      return members.map((member) =>
        member.agentId === agentId ? { ...member, reportsTo: managerId === PROJECT_ROOT ? null : managerId } : member,
      );
    });
  }

  return (
    <section class="team-setup-project">
      <h3>{t("app.team.setup.members")}</h3>
      <Show when={available().length}>
        <div class="team-setup-actions">
          <AgentPicker
            options={available()}
            value={pickedAgent()}
            name={agentName}
            label={t("app.team.setup.chooseAgent")}
            change={setPickedAgent}
          />
          <Button type="button" size="sm" variant="outline" onClick={addMember} disabled={!pickedAgent()}>
            {t("app.team.setup.addAgent")}
          </Button>
        </div>
      </Show>
      <Show when={props.members.length} fallback={<p>{t("app.team.setup.noMembers")}</p>}>
        <ul class="team-setup-list team-member-list">
          <For each={props.members}>
            {(member, index) => {
              const managerOptions = createMemo(() => [
                PROJECT_ROOT,
                ...props.managers
                  .filter(({ id }) => canReportTo(props.relationships, member.agentId, id))
                  .map(({ id }) => id),
              ]);
              const managerName = (id: string) =>
                id === PROJECT_ROOT ? t("app.team.setup.projectRoot") : reportingName(id);
              return (
                <li class="team-setup-heading">
                  <strong>{agentName(member.agentId)}</strong>
                  <div class="team-setup-actions">
                    <AgentPicker
                      options={managerOptions()}
                      value={member.reportsTo ?? PROJECT_ROOT}
                      name={managerName}
                      label={t("app.team.setup.reportsTo", { name: agentName(member.agentId) })}
                      change={(value) => {
                        if (value !== undefined && value !== (member.reportsTo ?? PROJECT_ROOT)) {
                          queueMicrotask(() => setManager(member.agentId, value));
                        }
                      }}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={t("app.team.setup.moveUp", { name: agentName(member.agentId) })}
                      disabled={index() === 0}
                      onClick={() => props.save((members) => moveProjectMember(members, member.agentId, -1))}
                    >
                      <ArrowUp />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={t("app.team.setup.moveDown", { name: agentName(member.agentId) })}
                      disabled={index() === props.members.length - 1}
                      onClick={() => props.save((members) => moveProjectMember(members, member.agentId, 1))}
                    >
                      <ArrowDown />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={t("app.team.setup.removeAgentNamed", { name: agentName(member.agentId) })}
                      onClick={() => props.remove(member.agentId)}
                    >
                      {t("app.team.setup.removeAgent")}
                    </Button>
                  </div>
                </li>
              );
            }}
          </For>
        </ul>
      </Show>
      <Show when={props.relationships.length}>
        <h3>{t("app.team.setup.reportingLines")}</h3>
        <ChartBranch nodes={chart()} name={reportingName} />
      </Show>
    </section>
  );
}

function AgentPicker(props: {
  options: string[];
  value: string | undefined;
  name: (id: string) => string;
  label: string;
  change: (id: string | undefined) => void;
}) {
  return (
    <Select<string>
      options={props.options}
      value={props.value}
      onChange={(value) => props.change(value ?? undefined)}
      placeholder={props.label}
      itemComponent={(item) => <SelectItem item={item.item}>{props.name(item.item.rawValue)}</SelectItem>}
    >
      <SelectTrigger size="sm" aria-label={props.label}>
        <SelectValue<string>>{(selection) => props.name(selection.selectedOption())}</SelectValue>
      </SelectTrigger>
      <SelectContent />
    </Select>
  );
}

function ChartBranch(props: { nodes: ProjectChartNode[]; name: (id: string) => string }) {
  return (
    <ul class="team-chart">
      <For each={props.nodes}>
        {(node) => (
          <li>
            <span>{props.name(node.agentId)}</span>
            <Show when={node.children.length}>
              <ChartBranch nodes={node.children} name={props.name} />
            </Show>
          </li>
        )}
      </For>
    </ul>
  );
}
