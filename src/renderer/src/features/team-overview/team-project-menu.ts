import { toast } from "@openbot/ui";
import type { SidebarProjectMenu } from "@openbot/ui/features/sidebar/sidebar-types";
import { useText } from "@openbot/ui/text";
import { createEffect, createSignal } from "solid-js";
import { useAuth } from "../account/account-context";
import { useServers } from "../servers/servers-context";
import { moveProjectMember, removeProjectMember } from "./team-project-members";
import {
  initializeTeamSetup,
  readTeamSetup,
  type TeamSetup,
  teamSetupKey,
  watchTeamSetup,
  writeTeamSetup,
} from "./team-setup-storage";

export function createLocalTeamSetup(enabled: () => boolean = () => true) {
  const { t } = useText();
  const { signedInAccount } = useAuth();
  const { activeServerId } = useServers();
  const key = () => teamSetupKey(signedInAccount()?.id ?? "signed-out", activeServerId());
  const [data, setData] = createSignal<TeamSetup>();
  createEffect(
    () => [key(), activeServerId(), enabled()] as const,
    ([storageKey, serverId, isEnabled]) => {
      if (!isEnabled) {
        setData(undefined);
        return;
      }
      const refresh = () => {
        try {
          setData(readTeamSetup(storageKey));
        } catch {
          setData(undefined);
        }
      };
      refresh();
      void initializeTeamSetup(storageKey, serverId);
      return watchTeamSetup(storageKey, refresh, (message) => toast.error(message ?? t("app.team.setup.storageError")));
    },
  );
  return { key, data, serverId: activeServerId };
}

export function createProjectMenu(
  open: (projectId: string) => void,
  enabled: () => boolean = () => true,
): SidebarProjectMenu {
  const { t } = useText();
  const { key, data, serverId } = createLocalTeamSetup(enabled);
  const projects = () => (data()?.projects ?? []).filter((project) => project.serverId === serverId());
  const reportFailure = (failure: unknown) =>
    toast.error(
      failure instanceof Error && failure.message.trim() ? failure.message : t("app.team.setup.storageError"),
    );
  function save(
    update: (project: TeamSetup["projects"][number]) => TeamSetup["projects"][number],
    projectId: string,
  ): void {
    try {
      const storageKey = key();
      const setup = readTeamSetup(storageKey);
      writeTeamSetup(
        storageKey,
        {
          ...setup,
          projects: setup.projects.map((project) =>
            project.id === projectId && project.serverId === serverId() ? update(project) : project,
          ),
        },
        serverId(),
      );
    } catch (failure) {
      reportFailure(failure);
    }
  }
  return {
    projects: () =>
      projects().map((project) => ({
        id: project.id,
        name: project.name,
        kind: project.kind,
        parentId: project.parentId,
        folderId: project.folderId,
        chatIds: [
          ...new Set([
            ...project.members.map((member) => member.agentId),
            ...project.instances.flatMap((instance) => (instance.agentId ? [instance.agentId] : [])),
            ...project.channelIds,
          ]),
        ],
      })),
    grouped: () => data()?.groupSidebar ?? false,
    setGrouped: (grouped) => {
      try {
        const storageKey = key();
        writeTeamSetup(storageKey, { ...readTeamSetup(storageKey), groupSidebar: grouped }, serverId());
      } catch (failure) {
        reportFailure(failure);
      }
    },
    open,
    move: (projectId, id, direction) =>
      save((project) => {
        if (project.members.some((member) => member.agentId === id)) {
          return { ...project, members: moveProjectMember(project.members, id, direction) };
        }
        const index = project.channelIds.indexOf(id);
        const destination = index + direction;
        if (index < 0 || destination < 0 || destination >= project.channelIds.length) return project;
        const channelIds = [...project.channelIds];
        channelIds.splice(index, 1);
        channelIds.splice(destination, 0, id);
        return { ...project, channelIds };
      }, projectId),
    moveProject: (projectId, targetProjectId, placement) => {
      try {
        const storageKey = key();
        const setup = readTeamSetup(storageKey);
        const source = setup.projects.find((project) => project.id === projectId && project.serverId === serverId());
        const target = setup.projects.find(
          (project) => project.id === targetProjectId && project.serverId === serverId(),
        );
        if (
          !source ||
          !target ||
          source.id === target.id ||
          source.parentId !== target.parentId ||
          source.folderId !== target.folderId
        )
          return;
        const siblings = setup.projects.filter(
          (project) =>
            project.serverId === serverId() &&
            project.parentId === source.parentId &&
            project.folderId === source.folderId,
        );
        const reordered = siblings.filter((project) => project.id !== source.id);
        const targetIndex = reordered.findIndex((project) => project.id === target.id);
        if (targetIndex < 0) return;
        reordered.splice(targetIndex + (placement === "after" ? 1 : 0), 0, source);
        let nextIndex = 0;
        const projects = setup.projects.map((project) => {
          if (
            project.serverId === serverId() &&
            project.parentId === source.parentId &&
            project.folderId === source.folderId
          ) {
            const replacement = reordered[nextIndex];
            nextIndex += 1;
            return replacement ?? project;
          }
          return project;
        });
        writeTeamSetup(storageKey, { ...setup, projects }, serverId());
      } catch (failure) {
        reportFailure(failure);
      }
    },
    entries: (chat) =>
      (data()?.projects ?? [])
        .filter((project) => project.serverId === serverId())
        .map((project) => ({
          id: project.id,
          name: project.name,
          included:
            chat.kind === "agent"
              ? project.members.some((member) => member.agentId === chat.id)
              : project.channelIds.includes(chat.id),
        })),
    toggle: (projectId, chat) => {
      save((project) => {
        if (chat.kind === "channel") {
          const channelIds = project.channelIds.includes(chat.id)
            ? project.channelIds.filter((id) => id !== chat.id)
            : [...project.channelIds, chat.id];
          return { ...project, channelIds };
        }
        const members = project.members.some((member) => member.agentId === chat.id)
          ? removeProjectMember(project.members, chat.id)
          : [...project.members, { agentId: chat.id, reportsTo: null }];
        return { ...project, members };
      }, projectId);
    },
  };
}
