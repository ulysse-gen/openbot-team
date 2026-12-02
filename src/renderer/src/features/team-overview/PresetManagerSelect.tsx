import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@openbot/ui";
import { useText } from "@openbot/ui/text";
import { createMemo } from "solid-js";
import { useAgents } from "../agents/agents-context";
import { canReportTo, type ProjectMember } from "./team-project-members";

const ROOT = "team-preset-root";

export interface PresetManagerOption {
  id: string;
  name: string;
}

export function PresetManagerSelect(props: {
  managers: PresetManagerOption[];
  relationships: ProjectMember[];
  sourceId?: string;
  value: string | null;
  label?: string;
  change: (id: string | null) => void;
}) {
  const { t } = useText();
  const { agentList } = useAgents();
  const options = createMemo(() => [
    ROOT,
    ...props.managers
      .filter(({ id }) => !props.sourceId || canReportTo(props.relationships, props.sourceId, id))
      .map(({ id }) => id),
  ]);
  const name = (id: string) =>
    id === ROOT
      ? t("app.team.setup.projectRoot")
      : (agentList().find((agent) => agent.id === id)?.name ??
        props.managers.find((manager) => manager.id === id)?.name ??
        t("app.team.setup.unavailableAgent"));

  return (
    <Select<string>
      options={options()}
      value={props.value && options().includes(props.value) ? props.value : ROOT}
      onChange={(value) => {
        if (value) props.change(value === ROOT ? null : value);
      }}
      itemComponent={(item) => <SelectItem item={item.item}>{name(item.item.rawValue)}</SelectItem>}
    >
      <SelectTrigger aria-label={props.label ?? t("app.team.graph.setManager")}>
        <SelectValue<string>>{(selection) => name(selection.selectedOption())}</SelectValue>
      </SelectTrigger>
      <SelectContent />
    </Select>
  );
}
