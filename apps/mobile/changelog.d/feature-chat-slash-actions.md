### Added

- The agent chat understands three standalone commands: `/clear` deletes the chat, `/newchat`
  starts a new chat, and `/compact` compacts the agent context. `/clear` and `/newchat` ask for
  the same confirmation as their settings rows, `/compact` starts directly, and every command
  follows the same availability rules and never sends a message to the agent.
- Settings → Preferences has a "Skip slash command confirmations" switch, off by default. When it
  is on, `/clear` and `/newchat` run without their confirmation; the settings rows keep asking.
