### Added

- The agent-chat composers on desktop, the web client and mobile understand three standalone
  commands: `/clear` deletes the chat like Agent Settings → Delete chat, `/newchat` starts a new
  chat like Agent Settings → New chat, and `/compact` compacts the agent context like the context
  meter button. `/clear` and `/newchat` ask for the same confirmation as their buttons, `/compact`
  starts directly, and every command follows the same availability rules and never sends a message
  to the agent.
- General settings and mobile Settings → Preferences have a "Skip slash command confirmations"
  switch, off by default. When it is on, `/clear` and `/newchat` run without their confirmation;
  the buttons in Agent Settings and the menus keep asking.

### Added

- A command list shows above the message box on desktop and the web client when a draft starts
  with `/`. Arrow keys move, Tab fills the command, Enter runs it, and Escape closes the list.
- General settings have a "Run slash commands on click" switch, off by default. When it is off, a
  click only fills the command.

### Changed

- A draft that starts with `/` is never sent as a message. An unknown command, a dictated command,
  a command with attachments or a reply, or a message box without commands keeps the draft.
