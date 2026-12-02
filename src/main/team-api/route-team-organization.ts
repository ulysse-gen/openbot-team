import { LOCAL_SERVER_ID } from "@openbot/contracts/ipc";
import { TEAM_API_ROUTES } from "@openbot/contracts/team-api-routes";
import type { TeamOrganizationAction, TeamOrganizationMutation, TeamSetup } from "@openbot/contracts/team-organization";
import { decodeTeamOrganizationApiMutation, TEAM_ORGANIZATION_CAPABILITY } from "@openbot/contracts/team-organization";
import { sourceText } from "@openbot/i18n/source";
import { runCauseEffect } from "../../backend/effect-boundary";
import {
  TeamOrganizationActionRejectedCause,
  TeamOrganizationRevisionConflictCause,
  type TeamOrganizationStore,
} from "../../backend/team-organization-store";
import { HttpError } from "./http-error";
import type { RouteOutcome, TeamApiRequestContext } from "./request-context";
import { readJson, requireAdmin } from "./request-helpers";

export async function routeTeamOrganization(
  context: TeamApiRequestContext,
  store: TeamOrganizationStore | undefined,
  serverId: string,
): Promise<RouteOutcome> {
  const { method, url, capabilities, member } = context;
  if (
    (method !== "GET" || url.pathname !== TEAM_API_ROUTES.teamOrganization.state) &&
    (method !== "POST" || url.pathname !== TEAM_API_ROUTES.teamOrganization.actions)
  )
    return "unmatched";
  if (!capabilities.has(TEAM_ORGANIZATION_CAPABILITY))
    throw new HttpError(400, sourceText("error.team.teamOrganizationUnsupported"));
  if (!store) throw new HttpError(503, sourceText("error.team.requestFailed"));
  requireAdmin(member);
  if (method === "GET") {
    return context.json(200, mapSnapshotServerScope(store.getSnapshot(), serverId));
  }
  const body = await readJson(context.request);
  let mutation: TeamOrganizationMutation;
  try {
    mutation = decodeTeamOrganizationApiMutation(body);
    mutation = {
      ...mutation,
      action: mapServerScope(mutation.action, serverId, false),
    };
  } catch {
    throw new HttpError(400, sourceText("error.team.teamOrganizationInvalid"));
  }
  try {
    const snapshot = await runCauseEffect(store.mutate(mutation.action, mutation.expectedRevision));
    return context.json(200, mapSnapshotServerScope(snapshot, serverId));
  } catch (error) {
    if (error instanceof TeamOrganizationRevisionConflictCause)
      throw new HttpError(409, sourceText("error.team.teamOrganizationRevisionConflict"));
    if (error instanceof TeamOrganizationActionRejectedCause)
      throw new HttpError(400, sourceText("error.team.teamOrganizationActionRejected"));
    throw new HttpError(500, sourceText("error.team.requestFailed"));
  }
}

function mapSnapshotServerScope(snapshot: ReturnType<TeamOrganizationStore["getSnapshot"]>, serverId: string) {
  return {
    ...snapshot,
    setup: {
      ...snapshot.setup,
      projects: snapshot.setup.projects.map((project) => ({
        ...project,
        serverId: project.serverId === LOCAL_SERVER_ID ? serverId : project.serverId,
      })),
    },
  };
}

function mapServerScope(action: TeamOrganizationAction, serverId: string, toClient: boolean): TeamOrganizationAction {
  const mapProject = (project: TeamSetup["projects"][number]) => ({
    ...project,
    serverId: toClient
      ? project.serverId === LOCAL_SERVER_ID
        ? serverId
        : project.serverId
      : project.serverId === serverId
        ? LOCAL_SERVER_ID
        : project.serverId,
  });
  if (action.type === "batch")
    return { type: "batch", actions: action.actions.map((entry) => mapServerScope(entry, serverId, toClient)) };
  if (action.type === "replace") {
    if (!toClient && action.setup.projects.some((project) => project.serverId !== serverId))
      throw new Error("A team organization can only contain projects from its own server.");
    return { type: "replace", setup: { ...action.setup, projects: action.setup.projects.map(mapProject) } };
  }
  if (action.type === "project:create") {
    if (!toClient && action.project.serverId !== serverId) throw new Error("A project must belong to this server.");
    return { ...action, project: mapProject(action.project) };
  }
  return action;
}
