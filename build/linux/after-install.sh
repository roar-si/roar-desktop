#!/bin/bash

if type update-alternatives >/dev/null 2>&1; then
    # Remove previous link if it doesn't use update-alternatives
    if [ -L '/usr/bin/${executable}' -a -e '/usr/bin/${executable}' -a "`readlink '/usr/bin/${executable}'`" != '/etc/alternatives/${executable}' ]; then
        rm -f '/usr/bin/${executable}'
    fi
    update-alternatives --install '/usr/bin/${executable}' '${executable}' '/opt/${sanitizedProductName}/${executable}' 100 || ln -sf '/opt/${sanitizedProductName}/${executable}' '/usr/bin/${executable}'
else
    ln -sf '/opt/${sanitizedProductName}/${executable}' '/usr/bin/${executable}'
fi

# Check if user namespaces are supported by the kernel and working with a quick test:
if ! { [[ -L /proc/self/ns/user ]] && unshare --user true; }; then
    # Use SUID chrome-sandbox only on systems without user namespaces:
    chmod 4755 '/opt/${sanitizedProductName}/chrome-sandbox' || true
else
    chmod 0755 '/opt/${sanitizedProductName}/chrome-sandbox' || true
fi

if hash update-mime-database 2>/dev/null; then
    update-mime-database /usr/share/mime || true
fi

if hash update-desktop-database 2>/dev/null; then
    update-desktop-database /usr/share/applications || true
fi

# Install apparmor profile. (Ubuntu 24+)
# First check if the version of AppArmor running on the device supports our profile.
# This is in order to keep backwards compatibility with Ubuntu 22.04 which does not support abi/4.0.
# In that case, we just skip installing the profile since the app runs fine without it on 22.04.
#
# Those apparmor_parser flags are akin to performing a dry run of loading a profile.
# https://wiki.debian.org/AppArmor/HowToUse#Dumping_profiles
#
# Unfortunately, at the moment AppArmor doesn't have a good story for backwards compatibility.
# https://askubuntu.com/questions/1517272/writing-a-backwards-compatible-apparmor-profile
if apparmor_status --enabled > /dev/null 2>&1; then
  APPARMOR_PROFILE_SOURCE='/opt/${sanitizedProductName}/resources/apparmor-profile'
  APPARMOR_PROFILE_TARGET='/etc/apparmor.d/${executable}'
  if apparmor_parser --skip-kernel-load --debug "$APPARMOR_PROFILE_SOURCE" > /dev/null 2>&1; then
    cp -f "$APPARMOR_PROFILE_SOURCE" "$APPARMOR_PROFILE_TARGET"

    # Updating the current AppArmor profile is not possible and probably not meaningful in a chroot'ed environment.
    # Use cases are for example environments where images for clients are maintained.
    # There, AppArmor might correctly be installed, but live updating makes no sense.
    if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then
      # Extra flags taken from dh_apparmor:
      # > By using '-W -T' we ensure that any abstraction updates are also pulled in.
      # https://wiki.debian.org/AppArmor/Contribute/FirstTimeProfileImport
      apparmor_parser --replace --write-cache --skip-read-cache "$APPARMOR_PROFILE_TARGET"
    fi
  else
    echo "Skipping the installation of the AppArmor profile as this version of AppArmor does not seem to support the bundled profile"
  fi
fi

# --- Roar network helper -----------------------------------------------------
# Installs the privileged helper as the roar-prowl systemd service. The binary
# is copied to /usr/lib/roar/roar-prowl, root-owned, so the service survives
# the app directory being replaced; it starts idle and does nothing on the
# network until the Roar app asks it to start interception. This runs on a
# fresh install and on every upgrade (dpkg "configure", rpm 1 or 2): install
# updates an existing service in place, keeps its token and widens, never
# narrows, the accounts it admits.
#
# The account that ran the package manager is admitted with an immediate,
# per-account grant: SUDO_UID for sudo, PKEXEC_UID for pkexec (which
# electron-updater uses). Members of the roar-prowl group are admitted too.
ROAR_HELPER_SRC='/opt/${sanitizedProductName}/resources/prowl/roar-prowl'
ROAR_HELPER_POLICY='/opt/${sanitizedProductName}/resources/prowl/install-policy.json'
roar_uid="$SUDO_UID"
if [ -z "$roar_uid" ] || [ "$roar_uid" = "0" ]; then roar_uid="$PKEXEC_UID"; fi
if [ ! -x "$ROAR_HELPER_SRC" ]; then
  echo "roar: $ROAR_HELPER_SRC is missing; the network helper was not installed" >&2
elif ! command -v systemctl >/dev/null 2>&1 || [ ! -d /run/systemd/system ]; then
  echo "roar: systemd is not running, so the network helper was not installed; Roar captures through its local proxy" >&2
elif [ -n "$roar_uid" ] && [ "$roar_uid" != "0" ]; then
  "$ROAR_HELPER_SRC" install --copy-to /usr/lib/roar/roar-prowl --policy-file "$ROAR_HELPER_POLICY" --peer-uid "$roar_uid" \
    || echo "roar: the network helper did not install; open Network > Setup in Roar to repair it" >&2
else
  "$ROAR_HELPER_SRC" install --copy-to /usr/lib/roar/roar-prowl --policy-file "$ROAR_HELPER_POLICY" \
    || echo "roar: the network helper did not install; open Network > Setup in Roar to repair it" >&2
fi
