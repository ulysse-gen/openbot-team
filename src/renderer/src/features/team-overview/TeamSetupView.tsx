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
import { SettingsField } from "@openbot/ui/components/SettingsPanel";
import { useText } from "@openbot/ui/text";
import { createEffect, createMemo, createSignal, createStore, For, onSettled, Show } from "solid-js";
import { useAuth } from "../account/account-context";
import { useAgents } from "../agents/agents-context";
import { useServers } from "../servers/servers-context";
import { useSidebar } from "../sidebar/sidebar-context";
import { type TeamPageTarget, useWindowPage } from "../window/window-page-context";
import type { PresetManagerOption } from "./PresetManagerSelect";
import { PresetManagerSelect } from "./PresetManagerSelect";
import { TeamPresetEditor } from "./TeamPresetEditor";
import { TeamProjectChannels } from "./TeamProjectChannels";
import { TeamProjectMembers } from "./TeamProjectMembers";
import { canNestProject, projectTree } from "./team-project-hierarchy";
import { type ProjectMember, projectReportingLinks, removeProjectMember } from "./team-project-members";
import {
  type AgentPreset,
  initializeTeamSetup,
  type PresetAssignment,
  readTeamSetup,
  type TeamProject,
  type TeamSetup,
  teamSetupKey,
  watchTeamSetup,
  writeTeamSetup,
} from "./team-setup-storage";

type ProjectDetailsDraft = Pick<TeamProject, "name" | "repository" | "instructions" | "parentId" | "folderId">;
const projectDetailsDrafts = new Map<string, Partial<ProjectDetailsDraft>>();
const projectDetailsDraftKey = (storageKey: string, project: TeamProject) =>
  JSON.stringify([storageKey, project.serverId, project.id]);

export function TeamSetupView(props: { section: "projects" | "presets" }) {
  const { signedInAccount } = useAuth();
  const { activeServerId } = useServers();
  const { teamTarget } = useWindowPage();
  const key = () => teamSetupKey(signedInAccount()?.id ?? "signed-out", activeServerId());
  return (
    <Show keyed when={key()}>
      {(storageKey) => (
        <TeamSetupWorkspace
          storageKey={storageKey}
          serverId={activeServerId()}
          section={props.section}
          target={teamTarget()}
        />
      )}
    </Show>
  );
}

function hasDuplicateProjectNames(projects: readonly TeamProject[]): boolean {
  const names = new Set<string>();
  for (const project of projects) {
    const key = JSON.stringify([
      project.serverId,
      project.parentId,
      project.folderId,
      project.name.trim().toLowerCase(),
    ]);
    if (names.has(key)) return true;
    names.add(key);
  }
  return false;
}

function TeamSetupWorkspace(props: {
  storageKey: string;
  serverId: string;
  section: "projects" | "presets";
  target?: TeamPageTarget | undefined;
}) {
  const { t } = useText();
  const [setup, setSetup] = createSignal<TeamSetup>();
  const [error, setError] = createSignal<string | null>(null);
  const [projectName, setProjectName] = createSignal("");
  const [kind, setKind] = createSignal<TeamProject["kind"]>(() =>
    props.target?.kind === "new-team" ? "team" : "project",
  );
  const kindName = (value: TeamProject["kind"]) =>
    t(value === "team" ? "app.team.graph.team" : "app.team.graph.project");
  const [selectedProject, selectProject] = createSignal(() =>
    props.target?.kind === "project" ? props.target.projectId : undefined,
  );
  let createInput: HTMLInputElement | undefined;
  createEffect(
    () => props.target,
    (target) => {
      if (target?.kind === "project") selectProject(target.projectId);
    },
  );
  const [pendingRemoval, setPendingRemoval] = createSignal<TeamProject>();
  const projects = createMemo(() => setup()?.projects.filter((project) => project.serverId === props.serverId) ?? []);
  const currentProject = createMemo(
    () => projects().find((project) => project.id === selectedProject()) ?? projects()[0],
  );

  function load(): void {
    try {
      setSetup(readTeamSetup(props.storageKey));
      setError(null);
    } catch {
      setError(t("app.team.setup.storageError"));
    }
  }

  onSettled(() => {
    load();
    void initializeTeamSetup(props.storageKey, props.serverId);
    if (props.section === "projects" && (props.target?.kind === "new" || props.target?.kind === "new-team")) {
      requestAnimationFrame(() => createInput?.focus());
    }
    return watchTeamSetup(props.storageKey, load, (message) => setError(message ?? t("app.team.setup.storageError")));
  });

  function save(update: (current: TeamSetup) => TeamSetup): boolean {
    try {
      const next = update(readTeamSetup(props.storageKey));
      if (hasDuplicateProjectNames(next.projects)) {
        setError(t("app.team.setup.duplicateProjectName"));
        return false;
      }
      writeTeamSetup(props.storageKey, next, props.serverId);
      setSetup(readTeamSetup(props.storageKey));
      setError(null);
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t("app.team.setup.storageError"));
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
      instances: [],
      channelIds: [],
      folderId: null,
      parentId: null,
      kind: kind(),
      globalPresets: [],
    };
    if (save((current) => ({ ...current, projects: [...current.projects, project] }))) {
      setProjectName("");
      selectProject(project.id);
    }
  }

  return (
    <section class="team-setup" aria-label={t("app.team.setup.title")}>
      <Show when={error()}>{(message) => <p role="alert">{message()}</p>}</Show>
      <Show when={setup()}>
        <Show
          when={props.section === "presets"}
          fallback={
            <div class="team-project-layout">
              <section class="team-project-index" aria-label={t("app.team.setup.projects")}>
                <h3>{t("app.team.setup.projects")}</h3>
                <form class="team-project-create" onSubmit={createProject}>
                  <Select<TeamProject["kind"]>
                    options={["project", "team"]}
                    value={kind()}
                    onChange={(value) => {
                      if (value) setKind(value);
                    }}
                    itemComponent={(item) => <SelectItem item={item.item}>{kindName(item.item.rawValue)}</SelectItem>}
                  >
                    <SelectTrigger size="sm" aria-label={t("app.team.setup.groupType")}>
                      <SelectValue<TeamProject["kind"]>>
                        {(selection) => kindName(selection.selectedOption())}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent />
                  </Select>
                  <Input
                    ref={(element) => {
                      createInput = element;
                    }}
                    required
                    aria-label={t(kind() === "team" ? "app.team.setup.newTeamName" : "app.team.setup.newProjectName")}
                    placeholder={t(kind() === "team" ? "app.team.setup.newTeamName" : "app.team.setup.newProjectName")}
                    value={projectName()}
                    onInput={(event) => setProjectName(event.currentTarget.value)}
                  />
                  <Button type="submit" size="sm">
                    {t(kind() === "team" ? "app.team.setup.createTeam" : "app.team.setup.createProject")}
                  </Button>
                </form>
                <nav class="team-project-list" aria-label={t("app.team.setup.projects")}>
                  <For each={projectTree(projects())}>
                    {({ project, depth }) => (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        class="team-project-list-item"
                        style={{
                          "padding-inline-start": `calc(var(--openbot-space-2) + ${Math.min(depth, 9)} * var(--openbot-space-2))`,
                        }}
                        aria-current={currentProject()?.id === project.id ? "true" : undefined}
                        onClick={() => selectProject(project.id)}
                      >
                        <span>{project.name}</span>
                        <small class="team-setup-count">{kindName(project.kind)}</small>
                      </Button>
                    )}
                  </For>
                </nav>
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
                        storageKey={props.storageKey}
                        project={() => currentProject()}
                        projects={projects()}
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
              openNew={props.target?.kind === "preset"}
              presets={setup()?.globalPresets ?? []}
              removeLabel={t("app.team.setup.removeGlobalPreset")}
              capacityLabel={t("app.team.setup.globalCapacity")}
              save={(preset) =>
                save((current) => ({ ...current, globalPresets: upsertPreset(current.globalPresets, preset) }))
              }
              remove={(presetId) => {
                const inUse =
                  setup()?.projects.some(
                    (project) =>
                      project.globalPresets.some(({ presetId: id }) => id === presetId) ||
                      project.instances.some((instance) => instance.presetId === presetId),
                  ) ?? false;
                if (inUse) {
                  setError(t("app.team.setup.globalPresetInUse"));
                  return false;
                }
                return save((current) => ({
                  ...current,
                  globalPresets: current.globalPresets.filter(({ id }) => id !== presetId),
                }));
              }}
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
                  projects: current.projects
                    .filter((entry) => entry.id !== project.id)
                    .map((entry) => (entry.parentId === project.id ? { ...entry, parentId: project.parentId } : entry)),
                }))
              ) {
                projectDetailsDrafts.delete(projectDetailsDraftKey(props.storageKey, project));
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

function projectPresetManagers(
  project: TeamProject,
  globalPresets: AgentPreset[],
  agents: { id: string; name: string }[],
): PresetManagerOption[] {
  const globalNames = new Map(globalPresets.map(({ id, name }) => [id, name]));
  const agentNames = new Map(agents.map(({ id, name }) => [id, name]));
  const candidates = [
    ...project.members.map(({ agentId }) => ({ id: agentId, name: agentNames.get(agentId) ?? agentId })),
    ...project.presets.map(({ id, name }) => ({ id, name })),
    ...project.globalPresets.flatMap(({ presetId }) => {
      const name = globalNames.get(presetId);
      return name ? [{ id: presetId, name }] : [];
    }),
  ];
  return [...new Map(candidates.map((candidate) => [candidate.id, candidate])).values()];
}

function PresetList(props: {
  title: string;
  openNew?: boolean;
  removeLabel?: string;
  capacityLabel?: string;
  presets: (AgentPreset & { reportsTo?: string | null })[];
  managers?: PresetManagerOption[];
  relationships?: ProjectMember[];
  save: (preset: AgentPreset, reportsTo: string | null) => boolean;
  remove?: ((presetId: string) => boolean) | undefined;
}) {
  const { t } = useText();
  const [editing, setEditing] = createSignal<string | true | undefined>(() => (props.openNew ? true : undefined));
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
                {preset.name}{" "}
                <span class="team-setup-count">{t("app.team.setup.capacityValue", { count: preset.capacity })}</span>
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={t("app.team.setup.editPreset", { name: preset.name })}
                aria-pressed={editing() === preset.id ? "true" : undefined}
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
            {...(props.removeLabel ? { removeLabel: props.removeLabel } : {})}
            {...(props.capacityLabel ? { capacityLabel: props.capacityLabel } : {})}
            managers={props.managers}
            relationships={props.relationships}
            save={props.save}
            remove={id === true ? undefined : () => props.remove?.(id) ?? false}
            close={() => setEditing(undefined)}
          />
        )}
      </Show>
    </>
  );
}

function ProjectPresets(props: {
  storageKey: string;
  project: () => TeamProject | undefined;
  projects: TeamProject[];
  globalPresets: AgentPreset[];
  save: (update: (project: TeamProject) => TeamProject) => boolean;
}) {
  const { t } = useText();
  const { agentList } = useAgents();
  const [presetId, setPresetId] = createSignal<string>();
  const available = createMemo(() =>
    props.globalPresets.filter(
      (preset) => !props.project()?.globalPresets.some((entry) => entry.presetId === preset.id),
    ),
  );
  const presetName = (id: string) => props.globalPresets.find((preset) => preset.id === id)?.name ?? id;
  const managers = createMemo(() => {
    const project = props.project();
    return project ? projectPresetManagers(project, props.globalPresets, agentList()) : [];
  });
  const relationships = createMemo(() => {
    const project = props.project();
    return project ? projectReportingLinks(project) : [];
  });

  function addPreset(): void {
    const id = presetId();
    if (!id || !available().some((preset) => preset.id === id)) return;
    if (
      props.save((project) =>
        project.globalPresets.some((entry) => entry.presetId === id)
          ? project
          : {
              ...project,
              globalPresets: [
                ...project.globalPresets,
                { presetId: id, instructions: "", capacity: 1, reportsTo: null },
              ],
            },
      )
    )
      setPresetId(undefined);
  }

  return (
    <div class="team-setup-project">
      <Show when={props.project()}>
        {(project) => (
          <ProjectDetails
            storageKey={props.storageKey}
            project={project()}
            projects={props.projects}
            save={props.save}
          />
        )}
      </Show>
      <TeamProjectMembers
        members={props.project()?.members ?? []}
        managers={managers()}
        relationships={relationships()}
        save={(update) => props.save((project) => ({ ...project, members: update(project.members) }))}
        remove={(agentId) =>
          props.save((project) => {
            const managerId = project.members.find((member) => member.agentId === agentId)?.reportsTo ?? null;
            return {
              ...project,
              members: removeProjectMember(project.members, agentId),
              presets: project.presets.map((preset) =>
                preset.reportsTo === agentId ? { ...preset, reportsTo: managerId } : preset,
              ),
              globalPresets: project.globalPresets.map((assignment) =>
                assignment.reportsTo === agentId ? { ...assignment, reportsTo: managerId } : assignment,
              ),
            };
          })
        }
      />
      <TeamProjectChannels
        ids={props.project()?.channelIds ?? []}
        save={(update) => props.save((project) => ({ ...project, channelIds: update(project.channelIds) }))}
      />
      <PresetList
        title={t("app.team.setup.projectPresets")}
        presets={props.project()?.presets ?? []}
        capacityLabel={t("app.team.setup.capacity")}
        managers={managers()}
        relationships={relationships()}
        save={(preset, reportsTo) =>
          props.save((project) => ({
            ...project,
            presets: upsertPreset(project.presets, preset).map((value) => ({
              ...value,
              reportsTo:
                value.id === preset.id
                  ? reportsTo
                  : (project.presets.find(({ id }) => id === value.id)?.reportsTo ?? null),
            })),
          }))
        }
        remove={(presetId) =>
          props.save((project) => ({
            ...project,
            presets: project.presets.filter(({ id }) => id !== presetId),
          }))
        }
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
            assignment={props.project()?.globalPresets.find((entry) => entry.presetId === id)}
            max={props.globalPresets.find((preset) => preset.id === id)?.capacity ?? 1}
            managers={managers()}
            relationships={relationships()}
            remove={() =>
              props.save((project) => ({
                ...project,
                globalPresets: project.globalPresets.filter((entry) => entry.presetId !== id),
              }))
            }
            save={(changes) =>
              props.save((project) => ({
                ...project,
                globalPresets: project.globalPresets.map((current) =>
                  current.presetId === id ? { ...current, ...changes } : current,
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
  storageKey: string;
  project: TeamProject;
  projects: TeamProject[];
  save: (update: (project: TeamProject) => TeamProject) => boolean;
}) {
  const { t } = useText();
  const { sidebarLayout } = useSidebar();
  const root = "team-project-no-folder";
  const nameOf = (id: string) =>
    id === root
      ? t("app.team.graph.noFolder")
      : (sidebarLayout().sections.find((folder) => folder.id === id)?.name ?? t("app.team.graph.noFolder"));
  const parentRoot = "team-root";
  const parentOptions = createMemo(() => [
    parentRoot,
    ...props.projects
      .filter((project) => canNestProject(props.projects, props.project.id, project.id))
      .map(({ id }) => id),
  ]);
  const folderOptions = createMemo(() => [root, ...sidebarLayout().sections.map((entry) => entry.id)]);
  const parentName = (id: string) =>
    props.projects.find((project) => project.id === id)?.name ?? t("app.team.setup.topLevel");
  type TextFields = Pick<TeamProject, "name" | "repository" | "instructions">;
  const draftKey = projectDetailsDraftKey(props.storageKey, props.project);
  const [draft, setDraft] = createStore<Partial<ProjectDetailsDraft>>({
    ...(projectDetailsDrafts.get(draftKey) ?? {}),
  });
  const updateDraft = (update: (draft: Partial<ProjectDetailsDraft>) => void) =>
    setDraft((next) => {
      update(next);
      projectDetailsDrafts.set(draftKey, { ...next });
    });
  const field = (key: keyof TextFields) => draft[key] ?? props.project[key];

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
        ...(draft.parentId === undefined ? {} : { parentId: draft.parentId }),
        ...(pickedParent() !== null
          ? { folderId: null }
          : draft.folderId === undefined
            ? {}
            : { folderId: draft.folderId }),
      }))
    ) {
      projectDetailsDrafts.delete(draftKey);
      setDraft((next) => {
        delete next.name;
        delete next.repository;
        delete next.instructions;
        delete next.parentId;
        delete next.folderId;
      });
    }
  }

  const pickedParent = () => (draft.parentId === undefined ? props.project.parentId : draft.parentId);
  const pickedFolder = () => (draft.folderId === undefined ? props.project.folderId : draft.folderId);
  return (
    <form class="team-setup-form" onSubmit={submit}>
      <h3>{t(props.project.kind === "team" ? "app.team.setup.teamDetails" : "app.team.setup.projectDetails")}</h3>
      <p>{t(props.project.kind === "team" ? "app.team.setup.teamPurpose" : "app.team.setup.projectPurpose")}</p>
      <SettingsField label={t("app.team.setup.projectName")}>
        <Input
          required
          value={field("name")}
          onInput={(event) =>
            updateDraft((next) => {
              next.name = event.currentTarget.value;
            })
          }
        />
      </SettingsField>
      <Show when={props.project.kind === "project" || Boolean(props.project.repository)}>
        <SettingsField label={t("app.team.setup.repository")}>
          <Input
            value={field("repository")}
            onInput={(event) =>
              updateDraft((next) => {
                next.repository = event.currentTarget.value;
              })
            }
          />
        </SettingsField>
      </Show>
      <SettingsField label={t("app.team.setup.projectBrief")}>
        <Textarea
          rows={3}
          value={field("instructions")}
          onInput={(event) =>
            updateDraft((next) => {
              next.instructions = event.currentTarget.value;
            })
          }
        />
      </SettingsField>
      <Show when={parentOptions().length > 1}>
        <div class="team-setup-actions">
          <span>{t("app.team.setup.parentGroup")}</span>
          <Select<string>
            options={parentOptions()}
            value={pickedParent() ?? parentRoot}
            onChange={(value) => {
              if (value && value !== (pickedParent() ?? parentRoot) && parentOptions().includes(value)) {
                updateDraft((next) => {
                  next.parentId = value === parentRoot ? null : value;
                  if (next.parentId !== null) next.folderId = null;
                });
              }
            }}
            itemComponent={(item) => <SelectItem item={item.item}>{parentName(item.item.rawValue)}</SelectItem>}
          >
            <SelectTrigger size="sm" aria-label={t("app.team.setup.parentGroup")}>
              <SelectValue<string>>{(selection) => parentName(selection.selectedOption())}</SelectValue>
            </SelectTrigger>
            <SelectContent />
          </Select>
        </div>
      </Show>
      <Show when={pickedParent() === null && sidebarLayout().sections.length > 0}>
        <div class="team-setup-actions">
          <span>{t("app.team.graph.folder")}</span>
          <Select<string>
            options={folderOptions()}
            value={folderOptions().includes(pickedFolder() ?? root) ? (pickedFolder() ?? root) : root}
            onChange={(value) => {
              if (value && value !== (pickedFolder() ?? root)) {
                updateDraft((next) => {
                  next.folderId = value === root ? null : value;
                });
              }
            }}
            itemComponent={(item) => <SelectItem item={item.item}>{nameOf(item.item.rawValue)}</SelectItem>}
          >
            <SelectTrigger size="sm" aria-label={t("app.team.graph.folder")}>
              <SelectValue<string>>{(selection) => nameOf(selection.selectedOption())}</SelectValue>
            </SelectTrigger>
            <SelectContent />
          </Select>
        </div>
      </Show>
      <div class="team-setup-actions">
        <Show when={Object.keys(draft).length > 0}>
          <span class="team-setup-count" role="status">
            {t("server.settings.unsavedChanges")}
          </span>
        </Show>
        <Button
          type="submit"
          size="sm"
          disabled={
            draft.name === undefined &&
            draft.repository === undefined &&
            draft.instructions === undefined &&
            draft.parentId === undefined &&
            draft.folderId === undefined
          }
        >
          {t("app.team.setup.save")}
        </Button>
      </div>
    </form>
  );
}

function ProjectInstructions(props: {
  name: string;
  assignment: PresetAssignment | undefined;
  max: number;
  managers: PresetManagerOption[];
  relationships: ProjectMember[];
  save: (value: Omit<PresetAssignment, "presetId">) => boolean;
  remove: () => boolean;
}) {
  const { t } = useText();
  const [draft, setDraft] = createStore<Partial<Omit<PresetAssignment, "presetId" | "capacity">>>({});
  const [capacityDraft, setCapacityDraft] = createSignal(String(props.assignment?.capacity ?? 1));
  const [confirmRemoval, setConfirmRemoval] = createSignal(false);
  const manager = () => (draft.reportsTo === undefined ? (props.assignment?.reportsTo ?? null) : draft.reportsTo);
  return (
    <details>
      <summary>
        {props.name} · {t("app.team.setup.capacityValue", { count: props.assignment?.capacity ?? 1 })}
      </summary>
      <form
        class="team-setup-form"
        onSubmit={(event) => {
          event.preventDefault();
          const limit = Number(capacityDraft());
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > props.max) return;
          if (
            props.save({
              capacity: limit,
              reportsTo: manager(),
              instructions: draft.instructions ?? props.assignment?.instructions ?? "",
            })
          )
            setDraft((next) => {
              delete next.reportsTo;
              delete next.instructions;
            });
        }}
      >
        <SettingsField label={t("app.team.setup.projectInstructions")}>
          <Textarea
            rows={3}
            value={draft.instructions ?? props.assignment?.instructions ?? ""}
            onInput={(event) =>
              setDraft((next) => {
                next.instructions = event.currentTarget.value;
              })
            }
          />
        </SettingsField>
        <SettingsField label={t("app.team.setup.capacity")}>
          <Input
            required
            type="number"
            min={1}
            max={props.max}
            step={1}
            value={capacityDraft()}
            onInput={(event) => setCapacityDraft(event.currentTarget.value)}
          />
        </SettingsField>
        <SettingsField label={t("app.team.setup.reportsTo", { name: props.name })}>
          <PresetManagerSelect
            managers={props.managers}
            relationships={props.relationships}
            sourceId={props.assignment?.presetId}
            value={manager()}
            label={t("app.team.setup.reportsTo", { name: props.name })}
            change={(id) =>
              setDraft((next) => {
                next.reportsTo = id;
              })
            }
          />
        </SettingsField>
        <div class="team-setup-actions">
          <Button type="submit" size="sm">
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
    </details>
  );
}
