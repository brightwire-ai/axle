"""Writes that stay inside a fleet checkout and do not follow a destination symlink."""

from __future__ import annotations

import os


class PathError(ValueError):
    pass


def _inside(root_real: str, path_real: str) -> bool:
    try:
        return os.path.commonpath([root_real, path_real]) == root_real
    except ValueError:
        return False


def checkout_root(root: str) -> str:
    """Create the checkout when missing. Refuse a checkout path that is itself a symlink."""
    root = os.path.abspath(root)
    if os.path.lexists(root) and os.path.islink(root):
        raise PathError(f"{root}: refusing to write through a symlink")
    os.makedirs(root, exist_ok=True)
    if not os.path.isdir(root):
        raise PathError(f"{root}: not a directory")
    return os.path.realpath(root)


def _makedirs_inside(root_real: str, directory: str) -> None:
    directory = os.path.abspath(directory)
    rel = os.path.relpath(directory, root_real)
    if rel.startswith(".."):
        raise PathError(f"{directory}: resolved path is outside the checkout")
    current = root_real
    if rel == ".":
        return
    for part in rel.split(os.sep):
        current = os.path.join(current, part)
        if os.path.lexists(current):
            real = os.path.realpath(current)
            if not _inside(root_real, real):
                raise PathError(f"{current}: resolved path is outside the checkout")
            if not os.path.isdir(real):
                raise PathError(f"{current}: not a directory")
            continue
        os.mkdir(current)


def write_text(root: str, path: str, text: str, encoding: str = "utf-8") -> None:
    """Write text to path. Refuse a destination symlink, and keep the target inside root."""
    root_real = checkout_root(root)
    path = os.path.abspath(path)
    if os.path.lexists(path) and os.path.islink(path):
        raise PathError(f"{path}: refusing to write through a symlink")
    parent = os.path.dirname(path)
    _makedirs_inside(root_real, parent)
    parent_real = os.path.realpath(parent)
    if not _inside(root_real, parent_real):
        raise PathError(f"{path}: resolved path is outside the checkout")
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
    nofollow = getattr(os, "O_NOFOLLOW", 0)
    if nofollow:
        flags |= nofollow
    try:
        fd = os.open(path, flags, 0o644)
    except OSError as exc:
        if os.path.lexists(path) and os.path.islink(path):
            raise PathError(f"{path}: refusing to write through a symlink") from exc
        raise
    with os.fdopen(fd, "w", encoding=encoding) as handle:
        handle.write(text)
    real = os.path.realpath(path)
    if not _inside(root_real, real):
        raise PathError(f"{path}: resolved path is outside the checkout")


def write_text_nofollow(path: str, text: str, encoding: str = "utf-8") -> None:
    """Write a caller-named file. Refuse a destination symlink."""
    path = os.path.abspath(path)
    if os.path.lexists(path) and os.path.islink(path):
        raise PathError(f"{path}: refusing to write through a symlink")
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
    nofollow = getattr(os, "O_NOFOLLOW", 0)
    if nofollow:
        flags |= nofollow
    try:
        fd = os.open(path, flags, 0o644)
    except OSError as exc:
        if os.path.lexists(path) and os.path.islink(path):
            raise PathError(f"{path}: refusing to write through a symlink") from exc
        raise
    with os.fdopen(fd, "w", encoding=encoding) as handle:
        handle.write(text)
