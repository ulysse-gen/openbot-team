import { Button, Input, Textarea } from "@openbot/ui";
import { useText } from "@openbot/ui/text";
import { createStore, Show } from "solid-js";
import { PresetManagerSelect } from "./PresetManagerSelect";
import { type AgentPreset, DEFAULT_PRESET_CAPACITY, type TeamProject } from "./team-setup-storage";

export function TeamPresetEditor(props: {
  preset?: AgentPreset & { reportsTo?: string | null };
  members?: TeamProject["members"] | undefined;
  save: (preset: AgentPreset, reportsTo: string | null) => boolean;
  close: () => void;
}) {
  const { t } = useText();
  const [draft, setDraft] = createStore({
    name: props.preset?.name ?? "",
    instructions: props.preset?.instructions ?? "",
    reportsTo: props.preset?.reportsTo ?? null,
    capacity: String(props.preset?.capacity ?? DEFAULT_PRESET_CAPACITY),
  });

  function submit(event: SubmitEvent): void {
    event.preventDefault();
    const name = draft.name.trim();
    const capacity = Number(draft.capacity);
    if (!name || !draft.instructions.trim() || !Number.isSafeInteger(capacity) || capacity < 1) return;
    if (
      props.save(
        { id: props.preset?.id ?? crypto.randomUUID(), name, instructions: draft.instructions, capacity },
        draft.reportsTo,
      )
    ) {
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
      <Show when={props.members}>
        {(members) => (
          <PresetManagerSelect
            members={members()}
            value={draft.reportsTo}
            change={(id) =>
              setDraft((next) => {
                next.reportsTo = id;
              })
            }
          />
        )}
      </Show>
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
