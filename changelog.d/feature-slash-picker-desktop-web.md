### Added

- A command list shows above the message box on desktop and the web client when a draft starts
  with `/`. Arrow keys move, Tab fills the command, Enter runs it, and Escape closes the list.
- General settings have a "Run slash commands on click" switch, off by default. When it is off, a
  click only fills the command.

### Changed

- A draft that starts with `/` is never sent as a message. An unknown command, a dictated command,
  a command with attachments or a reply, or a message box without commands keeps the draft.
