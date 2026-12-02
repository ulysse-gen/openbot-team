import { Button, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@openbot/ui";
import { useText } from "@openbot/ui/text";
import { createSignal, For, Show } from "solid-js";
import { useChannels } from "../channels/channels-context";

export function TeamProjectChannels(props: { ids: string[]; save: (update: (ids: string[]) => string[]) => boolean }) {
  const { t } = useText();
  const channels = useChannels();
  const [selected, select] = createSignal<string>();
  const channelName = (id: string) =>
    channels.state.channels.find((channel) => channel.id === id)?.name ?? t("app.team.setup.unavailableChannel");
  const available = () =>
    channels.state.channels
      .filter((channel) => !channel.archived && !props.ids.includes(channel.id))
      .map(({ id }) => id);

  function add(): void {
    const id = selected();
    if (!id || !available().includes(id)) return;
    if (props.save((ids) => (ids.includes(id) ? ids : [...ids, id]))) select(undefined);
  }

  return (
    <section class="team-setup-project">
      <h3>{t("app.team.setup.channels")}</h3>
      <Show when={available().length}>
        <div class="team-setup-actions">
          <Select<string>
            options={available()}
            value={selected()}
            onChange={(value) => select(value ?? undefined)}
            placeholder={t("app.team.setup.chooseChannel")}
            itemComponent={(item) => <SelectItem item={item.item}>{channelName(item.item.rawValue)}</SelectItem>}
          >
            <SelectTrigger size="sm" aria-label={t("app.team.setup.chooseChannel")}>
              <SelectValue<string>>{(selection) => channelName(selection.selectedOption())}</SelectValue>
            </SelectTrigger>
            <SelectContent />
          </Select>
          <Button type="button" size="sm" variant="outline" disabled={!selected()} onClick={add}>
            {t("app.team.setup.addChannel")}
          </Button>
        </div>
      </Show>
      <ul class="team-setup-list">
        <For each={props.ids} fallback={<li>{t("app.team.setup.noChannels")}</li>}>
          {(id) => (
            <li class="team-setup-heading">
              <strong>{channelName(id)}</strong>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => props.save((ids) => ids.filter((entry) => entry !== id))}
              >
                {t("common.remove")}
              </Button>
            </li>
          )}
        </For>
      </ul>
    </section>
  );
}
