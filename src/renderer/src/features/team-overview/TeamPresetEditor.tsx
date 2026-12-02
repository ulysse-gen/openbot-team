import { Button, Input, Textarea } from "@openbot/ui";
import { SettingsField } from "@openbot/ui/components/SettingsPanel";
import { useText } from "@openbot/ui/text";
import { createSignal, createStore, Show } from "solid-js";
import { type PresetManagerOption, PresetManagerSelect } from "./PresetManagerSelect";
import type { ProjectMember } from "./team-project-members";
import { type AgentPreset, DEFAULT_PRESET_CAPACITY } from "./team-setup-storage";

export function TeamPresetEditor(props: {
  preset?: AgentPreset & { reportsTo?: string | null };
  removeLabel?: string;
  capacityLabel?: string;
  managers?: PresetManagerOption[] | undefined;
  relationships?: ProjectMember[] | undefined;
  save: (preset: AgentPreset, reportsTo: string | null) => boolean;
  remove?: (() => boolean) | undefined;
  close: () => void;
}) {
  const { t } = useText();
  const [draft, setDraft] = createStore({
    name: props.preset?.name ?? "",
    instructions: props.preset?.instructions ?? "",
    reportsTo: props.preset?.reportsTo ?? null,
    capacity: String(props.preset?.capacity ?? DEFAULT_PRESET_CAPACITY),
  });
  const [confirmRemoval, setConfirmRemoval] = createSignal(false);
  const presetName = () => props.preset?.name || draft.name.trim() || t("app.team.setup.newPreset");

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
      <SettingsField label={t("app.team.setup.presetName")}>
        <Input
          required
          value={draft.name}
          onInput={(event) =>
            setDraft((next) => {
              next.name = event.currentTarget.value;
            })
          }
        />
      </SettingsField>
      <SettingsField label={t("app.team.setup.instructions")}>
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
      </SettingsField>
      <SettingsField label={props.capacityLabel ?? t("app.team.setup.capacity")}>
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
      </SettingsField>
      <Show when={props.managers}>
        {(managers) => (
          <SettingsField label={t("app.team.setup.reportsTo", { name: presetName() })}>
            <PresetManagerSelect
              managers={managers()}
              relationships={props.relationships ?? []}
              sourceId={props.preset?.id}
              value={draft.reportsTo}
              label={t("app.team.setup.reportsTo", { name: presetName() })}
              change={(id) =>
                setDraft((next) => {
                  next.reportsTo = id;
                })
              }
            />
          </SettingsField>
        )}
      </Show>
      <div class="team-setup-actions">
        <Button type="submit" size="sm">
          {t("app.team.setup.save")}
        </Button>
        <Show when={props.remove}>
          <Show
            when={confirmRemoval()}
            fallback={
              <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmRemoval(true)}>
                {props.removeLabel ?? t("app.team.setup.removePreset")}
              </Button>
            }
          >
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                if (props.remove?.()) props.close();
              }}
            >
              {t("app.team.setup.confirmPresetDeletion")}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmRemoval(false)}>
              {t("app.team.setup.cancel")}
            </Button>
          </Show>
        </Show>
        <Button type="button" variant="ghost" size="sm" onClick={props.close}>
          {t("app.team.setup.cancel")}
        </Button>
      </div>
    </form>
  );
}
