import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@openbot/ui";
import { useText } from "@openbot/ui/text";
import { createMemo } from "solid-js";
import { useAgents } from "../agents/agents-context";
import type { TeamProject } from "./team-setup-storage";

const ROOT = "team-preset-root";

export function PresetManagerSelect(props: {
  members: TeamProject["members"];
  value: string | null;
  change: (id: string | null) => void;
}) {
  const { t } = useText();
  const { agentList } = useAgents();
  const options = createMemo(() => [ROOT, ...props.members.map(({ agentId }) => agentId)]);
  const name = (id: string) =>
    id === ROOT
      ? t("app.team.setup.projectRoot")
      : (agentList().find((agent) => agent.id === id)?.name ?? t("app.team.setup.unavailableAgent"));

  return (
    <Select<string>
      options={options()}
      value={props.value && options().includes(props.value) ? props.value : ROOT}
      onChange={(value) => {
        if (value) props.change(value === ROOT ? null : value);
      }}
      itemComponent={(item) => <SelectItem item={item.item}>{name(item.item.rawValue)}</SelectItem>}
    >
      <SelectTrigger aria-label={t("app.team.graph.setManager")}>
        <SelectValue<string>>{(selection) => name(selection.selectedOption())}</SelectValue>
      </SelectTrigger>
      <SelectContent />
    </Select>
  );
}
