# SPDX-License-Identifier: AGPL-3.0-or-later
"""Process shim for the ``pwd`` module on platforms that do not provide it.

SearXNG imports :py:mod:`pwd` unconditionally from ``searx/valkeydb.py`` to
build a log message for failed Valkey connections.  Roar never configures a
Valkey URL, so the module is only needed to make the import succeed.  The
runner prepends this directory to ``sys.path`` ahead of the bundled
site-packages on Windows; it is never used for authentication.
"""

import os


class struct_passwd:  # pylint: disable=invalid-name,too-few-public-methods
    """Minimal stand-in for :py:class:`pwd.struct_passwd`."""

    def __init__(self, name, uid):
        self.pw_name = name
        self.pw_passwd = "x"
        self.pw_uid = uid
        self.pw_gid = uid
        self.pw_gecos = name
        self.pw_dir = os.path.expanduser("~")
        self.pw_shell = ""


def getpwuid(uid):
    """Return a synthetic passwd entry for ``uid``."""

    name = os.environ.get("USERNAME") or os.environ.get("USER") or "user"
    return struct_passwd(name, int(uid))


def getpwnam(name):
    """Return a synthetic passwd entry for ``name``."""

    return struct_passwd(str(name), os.getuid() if hasattr(os, "getuid") else 0)
