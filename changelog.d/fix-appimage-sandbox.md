### Security

- The Linux AppImage now fails closed when unprivileged user namespaces are restricted and the
  AppArmor profile is not installed. It prints the profile install command and exits instead of
  starting with `--no-sandbox`. Existing installations on Ubuntu 23.10+ or Debian 13 must install
  `resources/linux/openbot.apparmor` before the first launch after this update.
