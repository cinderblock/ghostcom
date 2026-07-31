"""Locating the kernel driver at runtime.

The driver is not published as its own package — each language binding
bundles binaries for the architectures it supports. For this package
that means a ``driver/<arch>/`` directory inside the installed package,
populated at publish time by ``scripts/build.ts stage:driver`` and
gitignored in between.

Working from a checkout there is no bundle, so we also look at the
driver's MSBuild output tree.

Note: no code signing solution exists yet, so anything found today is
test-signed and only loads with ``bcdedit /set testsigning on``.
"""

from __future__ import annotations

import platform
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

__all__ = ["BundledDriver", "current_driver_arch", "find_bundled_driver"]

# MSBuild spells the ARM platform "ARM64"; package layouts use the
# lowercase architecture. The bundle uses lowercase, the build tree
# uses MSBuild's.
_MSBUILD_PLATFORM = {"x64": "x64", "arm64": "ARM64"}

_PACKAGE_ROOT = Path(__file__).resolve().parent
# <repo>/src/python/ghostcom -> <repo>
_REPO_ROOT = _PACKAGE_ROOT.parent.parent.parent


@dataclass(frozen=True)
class BundledDriver:
    """A located driver package."""

    #: Directory holding ghostcom.sys / .inf / .cat.
    directory: Path
    #: Path to the primary INF — what pnputil wants.
    inf_path: Path
    #: Architecture these binaries were built for.
    arch: str
    #: True when found in the repo's build output rather than a bundle.
    from_source_tree: bool


def current_driver_arch() -> Optional[str]:
    """The running interpreter's architecture, mapped onto what we ship.

    Returns ``None`` on anything else — GhostCOM is Windows x64/ARM64.
    """
    machine = platform.machine().lower()
    if machine in ("amd64", "x86_64"):
        return "x64"
    if machine in ("arm64", "aarch64"):
        return "arm64"
    return None


def find_bundled_driver(arch: Optional[str] = None) -> Optional[BundledDriver]:
    """Find the driver package directory, or ``None`` if absent."""
    if arch is None:
        arch = current_driver_arch()
    if arch is None or arch not in _MSBUILD_PLATFORM:
        return None

    candidates = [
        # Published layout: <package>/driver/<arch>/
        (_PACKAGE_ROOT / "driver" / arch, False),
        # Checkout layout: <repo>/src/driver/build/<Platform>/Release/
        (
            _REPO_ROOT
            / "src"
            / "driver"
            / "build"
            / _MSBUILD_PLATFORM[arch]
            / "Release",
            True,
        ),
    ]

    for directory, from_source_tree in candidates:
        inf = directory / "ghostcom.inf"
        # Gate on the .sys too: a stale build directory can hold an INF
        # with no driver next to it, which would fail confusingly later
        # inside pnputil rather than here.
        if inf.is_file() and (directory / "ghostcom.sys").is_file():
            return BundledDriver(
                directory=directory,
                inf_path=inf,
                arch=arch,
                from_source_tree=from_source_tree,
            )
    return None
