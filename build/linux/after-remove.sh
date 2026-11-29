#!/bin/bash

# Delete the link to the binary
# update-alternatives --remove <name> <path>: 'path' must be the registered alternative binary,
# not the generic symlink — see https://man7.org/linux/man-pages/man1/update-alternatives.1.html
if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove '${executable}' '/opt/${sanitizedProductName}/${executable}'
else
    rm -f '/usr/bin/${executable}'
fi

APPARMOR_PROFILE_DEST='/etc/apparmor.d/${executable}'

# Remove and unload apparmor profile.
if [ -f "$APPARMOR_PROFILE_DEST" ]; then
  # Unload the profile from the running kernel before deleting the file so the
  # policy is not left enforced until the next reboot.  Mirror the chroot guard
  # used in the after-install script — live AppArmor operations are not
  # meaningful inside a chroot.
  # https://wiki.debian.org/AppArmor/HowToUse
  if apparmor_status --enabled > /dev/null 2>&1; then
    if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then
      apparmor_parser --remove "$APPARMOR_PROFILE_DEST" || true
    fi
  fi
  rm -f "$APPARMOR_PROFILE_DEST"
fi
# --- Roar network helper -----------------------------------------------------
# On removal (dpkg "remove"/"purge", rpm 0) the helper goes: the service
# stops (restoring the network) and is removed with its token and record, and
# Roar's authority leaves the system CA bundle if Roar placed it there.
# Captures are kept unless the package is purged. On an upgrade (dpkg
# "upgrade", rpm 1) nothing is removed: the new package's after-install has
# already updated the service in place.
case "$1" in
  remove|0)
    if [ -x /usr/lib/roar/roar-prowl ]; then
      /usr/lib/roar/roar-prowl uninstall --remove-binary || echo "roar: the network helper was not removed completely" >&2
    fi
    ;;
  purge)
    if [ -x /usr/lib/roar/roar-prowl ]; then
      /usr/lib/roar/roar-prowl uninstall --remove-binary --purge || echo "roar: the network helper was not removed completely" >&2
    else
      rm -rf /var/lib/roar-prowl
    fi
    ;;
esac
