import {
  Button,
  ConfirmDialog,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
} from "@openbot/ui";
import { useText } from "@openbot/ui/text";
import { createMemo, createSignal, createStore, For, onSettled, Show } from "solid-js";
import { useAuth } from "../account/account-context";
import { useServers } from "../servers/servers-context";
import { TeamPresetEditor } from "./TeamPresetEditor";
import { TeamProjectMembers } from "./TeamProjectMembers";
import {
  type AgentPreset,
  readTeamSetup,
  type TeamProject,
  type TeamSetup,
  teamSetupKey,
  watchTeamSetup,
  writeTeamSetup,
} from "./team-setup-storage";

export function TeamSetupView(props: { section: "projects" | "presets" }) {
  const { signedInAccount } = useAuth();
  const { activeServerId } = useServers();
  const key = () => teamSetupKey(signedInAccount()?.id ?? "signed-out");
  return (
    <Show keyed when={key()}>
      {(storageKey) => (
        <TeamSetupWorkspace storageKey={storageKey} serverId={activeServerId()} section={props.section} />
      )}
    </Show>
  );
}

function TeamSetupWorkspace(props: { storageKey: string; serverId: string; section: "projects" | "presets" }) {
  const { t } = useText();
  const [setup, setSetup] = createSignal<TeamSetup>();
  const [error, setError] = createSignal(false);
  const [projectName, setProjectName] = createSignal("");
  const [selectedProject, selectProject] = createSignal<string>();
  const [pendingRemoval, setPendingRemoval] = createSignal<TeamProject>();
  const projects = createMemo(() => setup()?.projects.filter((project) => project.serverId === props.serverId) ?? []);
  const currentProject = createMemo(
    () => projects().find((project) => project.id === selectedProject()) ?? projects()[0],
  );

  function load(): void {
    try {
      setSetup(readTeamSetup(props.storageKey));
      setError(false);
    } catch {
      setError(true);
    }
  }

  onSettled(() => {
    load();
    return watchTeamSetup(props.storageKey, load);
  });

  function save(update: (current: TeamSetup) => TeamSetup): boolean {
    try {
      const next = update(readTeamSetup(props.storageKey));
      writeTeamSetup(props.storageKey, next);
      setSetup(next);
      setError(false);
      return true;
    } catch {
      setError(true);
      return false;
    }
  }

  function createProject(event: SubmitEvent): void {
    event.preventDefault();
    const name = projectName().trim();
    if (!name) return;
    const project: TeamProject = {
      id: crypto.randomUUID(),
      serverId: props.serverId,
      name,
      repository: "",
      instructions: "",
      presets: [],
      members: [],
      globalPresets: [],
    };
    if (save((current) => ({ ...current, projects: [...current.projects, project] }))) {
      setProjectName("");
      selectProject(project.id);
    }
  }

  return (
    <section class="team-setup" aria-label={t("app.team.setup.title")}>
      <Show when={error()}>
        <p role="alert">{t("app.team.setup.storageError")}</p>
      </Show>
      <Show when={setup()}>
        <Show
          when={props.section === "presets"}
          fallback={
            <div class="team-project-layout">
              <section class="team-project-index" aria-label={t("app.team.setup.projects")}>
                <h3>{t("app.team.setup.projects")}</h3>
                <form class="team-project-create" onSubmit={createProject}>
                  <Input
                    required
                    aria-label={t("app.team.setup.projectName")}
                    placeholder={t("app.team.setup.projectName")}
                    value={projectName()}
                    onInput={(event) => setProjectName(event.currentTarget.value)}
                  />
                  <Button type="submit" size="sm">
                    {t("app.team.setup.createProject")}
                  </Button>
                </form>
                <div class="team-project-list">
                  <For each={projects()}>
                    {(project) => (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        class="team-project-list-item"
                        aria-current={currentProject()?.id === project.id ? "true" : "false"}
                        onClick={() => selectProject(project.id)}
                      >
                        {project.name}
                      </Button>
                    )}
                  </For>
                </div>
              </section>
              <div class="team-project-content">
                <Show when={currentProject()?.id} keyed fallback={<p>{t("app.team.setup.chooseProject")}</p>}>
                  {(id) => (
                    <>
                      <header class="team-setup-heading">
                        <h2>{currentProject()?.name}</h2>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => setPendingRemoval(currentProject())}
                        >
                          {t("app.team.setup.removeProject")}
                        </Button>
                      </header>
                      <ProjectPresets
                        project={() => currentProject()}
                        globalPresets={setup()?.globalPresets ?? []}
                        save={(update) =>
                          save((current) => ({
                            ...current,
                            projects: current.projects.map((project) =>
                              project.id === id ? update(project) : project,
                            ),
                          }))
                        }
                      />
                    </>
                  )}
                </Show>
              </div>
            </div>
          }
        >
          <div class="team-preset-library">
            <p>{t("app.team.setup.local")}</p>
            <PresetList
              title={t("app.team.setup.globalPresets")}
              presets={setup()?.globalPresets ?? []}
              save={(preset) =>
                save((current) => ({ ...current, globalPresets: upsertPreset(current.globalPresets, preset) }))
              }
            />
          </div>
        </Show>
      </Show>
      <Show when={pendingRemoval()} keyed>
        {(project) => (
          <ConfirmDialog
            open={true}
            onCancel={() => setPendingRemoval(undefined)}
            onConfirm={() => {
              if (
                save((current) => ({
                  ...current,
                  projects: current.projects.filter((entry) => entry.id !== project.id),
                }))
              ) {
                setPendingRemoval(undefined);
              }
            }}
            title={t("app.team.setup.removeProject")}
            description={t("app.team.setup.removeProjectDescription", { name: project.name })}
            confirmLabel={t("common.remove")}
            initialFocus="cancel"
          />
        )}
      </Show>
    </section>
  );
}

function upsertPreset(presets: AgentPreset[], preset: AgentPreset): AgentPreset[] {
  return presets.some(({ id }) => id === preset.id)
    ? presets.map((entry) => (entry.id === preset.id ? preset : entry))
    : [...presets, preset];
}

function PresetList(props: { title: string; presets: AgentPreset[]; save: (preset: AgentPreset) => boolean }) {
  const { t } = useText();
  const [editing, setEditing] = createSignal<string | true>();
  return (
    <>
      <div class="team-setup-heading">
        <h3>{props.title}</h3>
        <Button type="button" variant="outline" size="sm" onClick={() => setEditing(true)}>
          {t("app.team.setup.newPreset")}
        </Button>
      </div>
      <ul class="team-setup-list">
        <For each={props.presets} fallback={<li>{t("app.team.setup.noPresets")}</li>}>
          {(preset) => (
            <li class="team-setup-heading">
              <span>
                {preset.name} <span class="team-setup-count">×{preset.capacity}</span>
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-pressed={editing() === preset.id ? "true" : "false"}
                onClick={() => setEditing(preset.id)}
              >
                {t("app.team.setup.edit")}
              </Button>
            </li>
          )}
        </For>
      </ul>
      <Show when={editing()} keyed>
        {(id) => (
          <TeamPresetEditor
            {...(id === true ? {} : { preset: props.presets.find((preset) => preset.id === id) })}
            save={props.save}
            close={() => setEditing(undefined)}
          />
        )}
      </Show>
    </>
  );
}

function ProjectPresets(props: {
  project: () => TeamProject | undefined;
  globalPresets: AgentPreset[];
  save: (update: (project: TeamProject) => TeamProject) => boolean;
}) {
  const { t } = useText();
  const [presetId, setPresetId] = createSignal<string>();
  const available = createMemo(() =>
    props.globalPresets.filter(
      (preset) => !props.project()?.globalPresets.some((entry) => entry.presetId === preset.id),
    ),
  );
  const presetName = (id: string) => props.globalPresets.find((preset) => preset.id === id)?.name ?? id;

  function addPreset(): void {
    const id = presetId();
    if (!id || !available().some((preset) => preset.id === id)) return;
    if (
      props.save((project) =>
        project.globalPresets.some((entry) => entry.presetId === id)
          ? project
          : { ...project, globalPresets: [...project.globalPresets, { presetId: id, instructions: "" }] },
      )
    )
      setPresetId(undefined);
  }

  return (
    <div class="team-setup-project">
      <Show when={props.project()}>{(project) => <ProjectDetails project={project()} save={props.save} />}</Show>
      <TeamProjectMembers
        members={props.project()?.members ?? []}
        save={(update) => props.save((project) => ({ ...project, members: update(project.members) }))}
      />
      <PresetList
        title={t("app.team.setup.projectPresets")}
        presets={props.project()?.presets ?? []}
        save={(preset) => props.save((project) => ({ ...project, presets: upsertPreset(project.presets, preset) }))}
      />
      <h3>{t("app.team.setup.enabledPresets")}</h3>
      <Show when={available().length > 0}>
        <div class="team-setup-actions">
          <Select<string>
            options={available().map((preset) => preset.id)}
            value={presetId()}
            onChange={(value) => setPresetId(value ?? undefined)}
            placeholder={t("app.team.setup.choosePreset")}
            itemComponent={(item) => <SelectItem item={item.item}>{presetName(item.item.rawValue)}</SelectItem>}
          >
            <SelectTrigger size="sm" aria-label={t("app.team.setup.choosePreset")}>
              <SelectValue<string>>{(selection) => presetName(selection.selectedOption())}</SelectValue>
            </SelectTrigger>
            <SelectContent />
          </Select>
          <Button type="button" variant="outline" size="sm" disabled={!presetId()} onClick={addPreset}>
            {t("app.team.setup.enablePreset")}
          </Button>
        </div>
      </Show>
      <For
        each={props.project()?.globalPresets.map((entry) => entry.presetId)}
        fallback={<p>{t("app.team.setup.noEnabledPresets")}</p>}
      >
        {(id) => (
          <ProjectInstructions
            name={presetName(id)}
            value={props.project()?.globalPresets.find((entry) => entry.presetId === id)?.instructions ?? ""}
            remove={() =>
              props.save((project) => ({
                ...project,
                globalPresets: project.globalPresets.filter((entry) => entry.presetId !== id),
              }))
            }
            save={(instructions) =>
              props.save((project) => ({
                ...project,
                globalPresets: project.globalPresets.map((current) =>
                  current.presetId === id ? { ...current, instructions } : current,
                ),
              }))
            }
          />
        )}
      </For>
    </div>
  );
}

function ProjectDetails(props: {
  project: TeamProject;
  save: (update: (project: TeamProject) => TeamProject) => boolean;
}) {
  const { t } = useText();
  type Details = Pick<TeamProject, "name" | "repository" | "instructions">;
  const [draft, setDraft] = createStore<Partial<Details>>({});
  const field = (key: keyof Details) => draft[key] ?? props.project[key];

  function submit(event: SubmitEvent): void {
    event.preventDefault();
    const name = field("name").trim();
    if (!name) return;
    if (
      props.save((project) => ({
        ...project,
        ...(draft.name === undefined ? {} : { name }),
        ...(draft.repository === undefined ? {} : { repository: draft.repository.trim() }),
        ...(draft.instructions === undefined ? {} : { instructions: draft.instructions }),
      }))
    ) {
      setDraft((next) => {
        delete next.name;
        delete next.repository;
        delete next.instructions;
      });
    }
  }

  return (
    <form class="team-setup-form" onSubmit={submit}>
      <h3>{t("app.team.setup.projectDetails")}</h3>
      <label>
        {t("app.team.setup.projectName")}
        <Input
          required
          value={field("name")}
          onInput={(event) =>
            setDraft((next) => {
              next.name = event.currentTarget.value;
            })
          }
        />
      </label>
      <label>
        {t("app.team.setup.repository")}
        <Input
          value={field("repository")}
          onInput={(event) =>
            setDraft((next) => {
              next.repository = event.currentTarget.value;
            })
          }
        />
      </label>
      <label>
        {t("app.team.setup.projectBrief")}
        <Textarea
          rows={3}
          value={field("instructions")}
          onInput={(event) =>
            setDraft((next) => {
              next.instructions = event.currentTarget.value;
            })
          }
        />
      </label>
      <div class="team-setup-actions">
        <Button
          type="submit"
          size="sm"
          disabled={draft.name === undefined && draft.repository === undefined && draft.instructions === undefined}
        >
          {t("app.team.setup.save")}
        </Button>
      </div>
    </form>
  );
}

function ProjectInstructions(props: {
  name: string;
  value: string;
  save: (value: string) => boolean;
  remove: () => boolean;
}) {
  const { t } = useText();
  const [draft, setDraft] = createSignal<string>();
  const [confirmRemoval, setConfirmRemoval] = createSignal(false);
  return (
    <form
      class="team-setup-form"
      onSubmit={(event) => {
        event.preventDefault();
        const value = draft();
        if (value !== undefined && props.save(value)) setDraft(undefined);
      }}
    >
      <label>
        <strong>{props.name}</strong>
        {t("app.team.setup.projectInstructions")}
        <Textarea rows={3} value={draft() ?? props.value} onInput={(event) => setDraft(event.currentTarget.value)} />
      </label>
      <div class="team-setup-actions">
        <Button type="submit" size="sm" disabled={draft() === undefined}>
          {t("app.team.setup.save")}
        </Button>
        <Show
          when={confirmRemoval()}
          fallback={
            <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmRemoval(true)}>
              {t("app.team.setup.removePreset")}
            </Button>
          }
        >
          <Button type="button" size="sm" variant="outline" onClick={props.remove}>
            {t("app.team.setup.confirmRemoval")}
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmRemoval(false)}>
            {t("app.team.setup.cancel")}
          </Button>
        </Show>
      </div>
    </form>
  );
}
