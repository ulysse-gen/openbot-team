### Security

- The Linux AppImage now fails closed when unprivileged user namespaces are restricted and the
  AppArmor profile is not installed. It explains whether the cause is AppArmor, a missing `unshare`
  or `util-linux`, a kernel setting, or another container restriction, and never adds
  `--no-sandbox`.
- On a desktop with `pkexec` and `zenity`, the launcher offers a one-time install of the bundled
  profile. Otherwise it prints commands that extract the profile from the AppImage file itself, with
  shell-quoted paths.
- The launcher copies the profile into a fresh private temporary directory and verifies the copy's
  SHA-256 before publishing the install command. It no longer writes to a predictable user cache
  path.
- A failed launch is recorded in `~/.local/state/openbot/launch-error.log` (or
  `$XDG_STATE_HOME/openbot/launch-error.log`) and falls back to a desktop notification when no
  dialog tool is available, so an updater relaunch with discarded stderr is not silent.
- Existing installations on Ubuntu 23.10+ or Debian 13 must install the profile before the first
  launch after this update. The launcher shows the instructions and exits instead of restarting with
  `--no-sandbox`; local data is not changed.
