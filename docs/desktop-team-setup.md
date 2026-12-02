# Set up a team on desktop

Team setup is a desktop feature for server administrators. The web client does not yet expose
team management, and the mobile app is unchanged. Temporary workers are created and cleaned up
by the desktop host's agent runtime, so this workflow is intentionally desktop-only. A remote
server must advertise `team-organization-v1` (Team API protocol 10); older servers keep the
normal Agents view without team-management controls. Setup edits need a live connection to the
selected server; the view retries reads while it is open after a disconnect.

Open **Team** to see a graph of the active server's projects. Project blocks open the
project editor. Agent and channel blocks open their chats. Dashed arrows show project
membership. Solid arrows connect a manager to the agents that report to them. Right-click
an agent block and select **Reports to** to change its manager.

To create a project or a global preset, use **+** in the Agents sidebar. In a project,
save the repository URL or path and any shared instructions. Choose an existing sidebar
folder to group it with other projects in the graph. Use **Sort projects** to sort by
name or folder. In manual order, right-click a project block to move it up or down.

Right-click an agent or channel in Agents and use **Assign to…** to add or remove
its membership. This also works for chats that are already in a folder. To view a
project's chats, choose it in the sidebar's **Filter → Projects and teams** menu or add its tab
from **Edit tabs**. Use **Filter → Group by project and team** to show expandable
projects and teams with their chats alongside your regular folders. A project can be
placed in a folder from its details. The regular chat order applies. In a project's manual order,
right-click an agent or channel to move it up or down, or use the arrows in **Project team**.
Choose a manager in **Project team** to change the reporting lines.

In **Team → Global presets**, create a preset to reuse its base instructions across
projects. To enable it in a project, choose it under **Global presets in this project**
and click **Add to project**. You can add instructions specific to that project and set
its concurrent-agent limit up to the preset's global limit. Use **Project presets** to
create a preset whose base instructions belong to one project. Its limit starts at one.

The desktop host saves this setup for the current app profile and shares it with its
local agents. Projects are scoped by server. The graph shows membership and reporting;
the Agents list can group project and team members beside ordinary folders. Each
assignment has one configured limit; it does not reserve a running agent until one is
requested.

Only a server administrator can read or change the shared team setup because it includes
repository locations, project instructions, and preset instructions. The graph and project
controls are available only when the selected server supports the Team organization feature.

Use **+ → Create team** to make a team. Projects and teams can contain other projects or
teams. Set a parent in the editor or in the block's context menu. Select a branch with
**Focus branch** to see it and its descendants. Within each project or team, agents
can report through multiple levels. OpenBot prevents cycles in both kinds of hierarchy.

Expand an assigned global preset to edit its project instructions, capacity, and
reporting line. Its project capacity starts at one and cannot exceed its global
capacity. A preset created in a project can also report to an agent or another preset
in that project. Start a manager preset first when its workers should report to a live
temporary manager.

Use teams for standing groups of agents, shared presets, and reporting. Use projects
for initiatives with their own repository and work instructions.

## Agent tools

Agents can read the structure with `openbot.list_team_organization` and change it with
`openbot.manage_team_organization`. The change tool creates, edits, nests and removes
projects and teams; manages global and project presets; sets preset instructions,
capacity and reporting; assigns agents and channels; and changes the display settings.
Read the current structure first and reuse its ids. Nesting cannot cross servers or
form loops. Reporting lines cannot form loops either. A project or team with children
must be emptied before it is deleted.

Global presets are templates: adding one to a project/team makes it available there.
The per-project limit cannot exceed the global preset limit. The limit constrains how
many temporary agents can be active from that preset in that project/team. Use
`openbot.request_project_agent` with a concrete task to start one. The new agent gets
the project repository and instructions, preset instructions, project-specific preset
instructions, and its reporting target. It inherits the requester's model and access
limits. For repository work, agents use regular shell Git commands.

The temporary agent sends its result to the configured manager (or its requester when
no manager is set), then calls `openbot.complete_project_agent`. Its profile and chat
remain for 24 hours so the requester can review the result. Automatic cleanup waits for
queued work to finish before it removes the agent. The requester or a permanent project
member can pass `removeNow: true` to remove it earlier after its current turn ends;
queued messages are canceled as part of that early removal. A temporary project agent
cannot complete or remove a sibling worker.
`openbot.list_team_organization` shows active and completed assignments, so agents can
avoid exceeding configured capacity and find work retained for review.
