"""Locating the kernel driver's *installable files*.

The driver is **not** bundled in this package. It is a kernel-mode,
administrator-installed, system-wide singleton — exactly one copy per
machine, shared by every GhostCOM binding. Shipping a copy inside each
npm / PyPI / crates package would mean four copies of one file the user
still has to install by hand, plus version skew whenever the bundled
copy and the installed one disagree. It would also mean four things to
code-sign instead of one.

So the driver is distributed as a single signed artifact on the GitHub
Release, installed once, and every binding then talks to whatever is
installed — negotiating compatibility through the protocol major version
rather than by shipping matched bytes.

This module exists for the *installer* path only: finding driver files
on disk so they can be handed to ``pnputil``. To ask whether the driver
is usable, call :meth:`ghostcom.Control.is_driver_available` instead.
"""

from __future__ import annotations

import os
import platform
from dataclasses import dataclass
from pathlib import Path
from typing import List, Optional, Tuple

__all__ = ["DriverPackage", "current_driver_arch", "find_driver_package",
           "require_driver_package"]

# MSBuild spells the ARM platform "ARM64"; package ecosystems spell the
# architecture "arm64".
_MSBUILD_PLATFORM = {"x64": "x64", "arm64": "ARM64"}

_PACKAGE_ROOT = Path(__file__).resolve().parent
# <repo>/python/ghostcom -> <repo>
_REPO_ROOT = _PACKAGE_ROOT.parent.parent


@dataclass(frozen=True)
class DriverPackage:
    """A located set of installable driver files."""

    #: Directory holding ghostcom.sys / .inf / .cat.
    directory: Path
    #: Path to the primary INF — what pnputil wants.
    inf_path: Path
    #: Architecture these binaries were built for.
    arch: str
    #: Where it was found: ``"env"`` or ``"source-tree"``.
    source: str


def current_driver_arch() -> Optional[str]:
    """The interpreter's architecture, mapped onto what we ship.

    Returns ``None`` on anything else — GhostCOM is Windows x64/ARM64.
    """
    machine = platform.machine().lower()
    if machine in ("amd64", "x86_64"):
        return "x64"
    if machine in ("arm64", "aarch64"):
        return "arm64"
    return None


def find_driver_package(arch: Optional[str] = None) -> Optional[DriverPackage]:
    """Find driver files to install, or ``None`` if none are present.

    Search order:

    1. ``GHOSTCOM_DRIVER_PATH`` — point this at an unpacked release
       archive. This is the supported path for an installed package.
    2. This repo's MSBuild output, for a development checkout.

    An installed package on a normal machine finds nothing here, and
    that is correct: download the driver archive from the GitHub Release
    and install it, or point ``GHOSTCOM_DRIVER_PATH`` at it.
    """
    if arch is None:
        arch = current_driver_arch()
    if arch is None or arch not in _MSBUILD_PLATFORM:
        return None

    candidates: List[Tuple[Path, str]] = []

    override = os.environ.get("GHOSTCOM_DRIVER_PATH")
    if override:
        candidates.append((Path(override), "env"))

    candidates.append(
        (
            _REPO_ROOT
            / "driver"
            / "windows"
            / "build"
            / _MSBUILD_PLATFORM[arch]
            / "Release",
            "source-tree",
        )
    )

    for directory, source in candidates:
        inf = directory / "ghostcom.inf"
        # Gate on the .sys too: a stale build directory can hold an INF
        # with no driver next to it, which fails confusingly later
        # inside pnputil rather than here.
        if inf.is_file() and (directory / "ghostcom.sys").is_file():
            return DriverPackage(
                directory=directory, inf_path=inf, arch=arch, source=source
            )
    return None


def require_driver_package(arch: Optional[str] = None) -> DriverPackage:
    """Like :func:`find_driver_package`, but raises with instructions."""
    found = find_driver_package(arch)
    if found is not None:
        return found

    arch_name = arch or current_driver_arch() or platform.machine()
    raise FileNotFoundError(
        f"No GhostCOM driver files found for {arch_name}.\n"
        "The driver is not bundled with this package - it is installed "
        "separately, once per machine.\n"
        f"  - download ghostcom-driver-<version>-{arch_name}.zip from the "
        "GitHub Release and install it, or\n"
        "  - set GHOSTCOM_DRIVER_PATH to an unpacked copy, or\n"
        "  - from a checkout, run `bun run build:driver`."
    )
