### Security

- The Linux AppImage now fails closed when unprivileged user namespaces are restricted and the
  AppArmor profile is not installed. It explains whether the cause is AppArmor, a missing `unshare`
  or `util-linux`, a kernel setting, or another container restriction, and never adds
  `--no-sandbox`.
- On a desktop with `pkexec` and `zenity`, the launcher offers a one-time install of the bundled
  profile. `pkexec` and the printed `sudo` recovery command use one privileged script: it stages a
  root-owned copy, verifies the staged and installed bytes, and re-executes the AppImage so AppArmor
  attaches the new profile. `pkexec` receives the verified private copy, not the user's FUSE mount,
  so root does not need access to the mount. Otherwise the launcher prints extraction steps with
  shell-quoted paths.
- The launcher copies the profile into a fresh private temporary directory and verifies the copy's
  SHA-256 before publishing the install command. It no longer writes to a predictable user cache
  path.
- A failed launch is recorded in a new `~/.local/state/openbot/launch-error.*` file (or under
  `$XDG_STATE_HOME`) and falls back to a desktop notification when no dialog tool is available, so
  an updater relaunch with discarded stderr is not silent. The log is created once with `O_EXCL` and
  is not reopened by path, so a fixed-name symlink cannot redirect it. On a desktop, the GUI failure
  dialog opens the log in a selectable plain-text view, not a Pango-markup label; if Zenity exits
  without showing it, the launcher sends a notification with the log path.
- Namespace diagnosis checks kernel-disabled settings before AppArmor, so an AppArmor profile is
  never offered when the kernel setting is the blocker. Path matching mirrors the shipped profile:
  the AppImage must sit directly in `/home/<user>/Applications`, `Desktop`, `Downloads`, or
  `.local/bin`, or in `/opt/OpenBot`, with an `OpenBot*.AppImage` name. Other paths are told to move
  there instead of editing the profile; edited bytes are rejected by the verified installer.
- Existing installations on Ubuntu 23.10+ or Debian 13 must install the profile before the first
  launch after this update. The launcher shows the instructions and exits instead of restarting with
  `--no-sandbox`; local data is not changed.
