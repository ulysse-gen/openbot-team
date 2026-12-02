import { Button, Input, Textarea } from "@openbot/ui";
import { useText } from "@openbot/ui/text";
import { createStore } from "solid-js";
import { type AgentPreset, DEFAULT_PRESET_CAPACITY } from "./team-setup-storage";

export function TeamPresetEditor(props: {
  preset?: AgentPreset;
  save: (preset: AgentPreset) => boolean;
  close: () => void;
}) {
  const { t } = useText();
  const [draft, setDraft] = createStore({
    name: props.preset?.name ?? "",
    instructions: props.preset?.instructions ?? "",
    capacity: String(props.preset?.capacity ?? DEFAULT_PRESET_CAPACITY),
  });

  function submit(event: SubmitEvent): void {
    event.preventDefault();
    const name = draft.name.trim();
    const capacity = Number(draft.capacity);
    if (!name || !draft.instructions.trim() || !Number.isSafeInteger(capacity) || capacity < 1) return;
    if (props.save({ id: props.preset?.id ?? crypto.randomUUID(), name, instructions: draft.instructions, capacity })) {
      props.close();
    }
  }

  return (
    <form class="team-setup-form" onSubmit={submit}>
      <label>
        {t("app.team.setup.presetName")}
        <Input
          required
          value={draft.name}
          onInput={(event) =>
            setDraft((next) => {
              next.name = event.currentTarget.value;
            })
          }
        />
      </label>
      <label>
        {t("app.team.setup.instructions")}
        <Textarea
          required
          rows={4}
          value={draft.instructions}
          onInput={(event) =>
            setDraft((next) => {
              next.instructions = event.currentTarget.value;
            })
          }
        />
      </label>
      <label>
        {t("app.team.setup.capacity")}
        <Input
          required
          type="number"
          min={1}
          step={1}
          max={Number.MAX_SAFE_INTEGER}
          value={draft.capacity}
          onInput={(event) =>
            setDraft((next) => {
              next.capacity = event.currentTarget.value;
            })
          }
        />
      </label>
      <div class="team-setup-actions">
        <Button type="submit" size="sm">
          {t("app.team.setup.save")}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={props.close}>
          {t("app.team.setup.cancel")}
        </Button>
      </div>
    </form>
  );
}
