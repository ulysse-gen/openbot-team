# Set up a team on desktop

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
and click **Add to project**. You can add instructions specific to that project.
Use **Project presets** to create a preset for one project. Concurrent capacity starts
at one. A global preset's capacity is shared across the projects that use it.

The desktop saves this setup in the current app profile for your account. Projects are
scoped by server. The graph shows the configuration. Agent tools, queues, and instance
creation do not use these settings yet.

Use **+ → Create team** to make a team. Projects and teams can contain other projects or
teams. Set a parent in the editor or in the block's context menu. Select a branch with
**Focus branch** to see it and its descendants. Within each project or team, agents
can report through multiple levels. OpenBot prevents cycles in both kinds of hierarchy.

Expand an assigned global preset to edit its project instructions, capacity, and
reporting line. Its project capacity starts at one and cannot exceed its global
capacity. A preset created in a project can also report to an agent in that project.

Use teams for standing groups of agents, shared presets, and reporting. Use projects
for initiatives with their own repository and work instructions.
