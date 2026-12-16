"""Files that the desktop GUI attaches to a task, instructions, or a chat message.

The agents run in the workspace. Some providers cannot read files outside the
workspace, and a file outside it can move or change after the message. Thus
mash copies each attached file from outside the workspace into
`<workspace>/.mash/attachments/<batch>/`. The `.mash/.gitignore` file keeps the
copies out of Git. A file or folder that is already in the workspace is not
copied: the message refers to its workspace path. See PROTOCOL.md 4.9.

Each send, and each paste, makes its own batch folder. A conversation owns
the batches that its saved user texts refer to. Mash removes those batches
when the conversation is deleted, except a batch that another conversation of
the same workspace also refers to. An unsent pasted copy is removed when the
user removes its chip or discards its draft.
"""
import base64
import binascii
import json
import os
import re
import secrets
import shutil
import stat
import time
from pathlib import Path

from .exchange import ensure_directory, initialize_workspace

MAX_ITEMS = 100
# Pasted data goes through the JSON line protocol, so it has a limit. A file
# that the user selects or drops has no size limit.
MAX_DATA_BYTES = 25 * 1024 * 1024
MAX_NAME_BYTES = 200


# The batch folder in a reference such as `@.mash/attachments/<batch>/a.png`.
BATCH_NAME = re.compile(r"\d{8}T\d{6}-[0-9a-f]{6}")
BATCH_REFERENCE = re.compile(r"\.mash/attachments/(\d{8}T\d{6}-[0-9a-f]{6})/")


class AttachmentError(ValueError):
    pass


def conversation_batches(directory):
    """Return the batch names that the saved user texts of one conversation
    refer to: `conversation.json` (task, instructions, notes, follow-ups) and
    the chat messages. Agent output is not read, so an agent that names a
    file of another conversation does not make it a reference."""
    directory = Path(directory)
    names = set()
    paths = [directory / "conversation.json", *sorted((directory / "chat").glob("turn-*-message.md")),
             *sorted((directory / "chat").glob("turn-*-steer-*.md"))]
    for path in paths:
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except (FileNotFoundError, NotADirectoryError):
            continue
        names.update(BATCH_REFERENCE.findall(text))
    return names


def workspace_batches(state_dir, workspace, exclude=None):
    """Return the batch names that the conversations of `workspace` in
    `state_dir` refer to. `exclude` is a conversation directory to skip."""
    workspace = str(Path(workspace).resolve())
    exclude = Path(exclude).resolve() if exclude is not None else None
    names = set()
    for path in Path(state_dir).expanduser().glob("*/conversation.json"):
        if exclude is not None and path.parent.resolve() == exclude:
            continue
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(data, dict) and data.get("workspace") == workspace:
            names |= conversation_batches(path.parent)
    return names


def _attachments_root(workspace):
    """Return `<workspace>/.mash/attachments`, or None if it does not exist.
    Refuse a symbolic link or another file type in the path."""
    root = Path(workspace) / ".mash" / "attachments"
    for path in (root.parent, root):
        try:
            info = path.lstat()
        except FileNotFoundError:
            return None
        if not stat.S_ISDIR(info.st_mode):
            raise AttachmentError(f"Unsafe attachments folder: {path}")
    return root


def remove_batches(workspace, names):
    """Remove the named batch folders of `workspace`. Missing folders are
    skipped. Return the sorted names of the removed folders."""
    root = _attachments_root(workspace)
    if root is None:
        return []
    removed = []
    for name in sorted(names):
        if not BATCH_NAME.fullmatch(name):
            continue
        batch = root / name
        try:
            info = batch.lstat()
        except FileNotFoundError:
            continue
        if not stat.S_ISDIR(info.st_mode):
            raise AttachmentError(f"Unsafe attachment batch: {batch}")
        shutil.rmtree(batch)
        removed.append(name)
    return removed


def discard_copies(workspace, paths, state_dir):
    """Remove unsent pasted copies: files directly in a batch folder of
    `<workspace>/.mash/attachments/`. Other paths are skipped. A file in a
    batch that a conversation refers to stays, because a sent message can
    use it. An empty batch folder is removed. Return the removed paths."""
    if not isinstance(paths, list):
        raise AttachmentError("The path list is not valid.")
    root = _attachments_root(workspace)
    if root is None:
        return []
    used = None
    removed = []
    for raw in paths:
        if not isinstance(raw, str) or not raw:
            continue
        path = Path(os.path.normpath(raw))
        batch = path.parent
        if batch.parent != root or not BATCH_NAME.fullmatch(batch.name):
            continue
        if used is None:
            used = workspace_batches(state_dir, workspace)
        if batch.name in used:
            continue
        try:
            if not stat.S_ISDIR(batch.lstat().st_mode) or not stat.S_ISREG(path.lstat().st_mode):
                continue
        except FileNotFoundError:
            continue
        path.unlink()
        removed.append(str(path))
        try:
            batch.rmdir()
        except OSError:
            pass
    return removed


def safe_name(name, fallback="attachment"):
    """Return a file name without folder parts or control characters."""
    if not isinstance(name, str):
        name = ""
    name = name.replace("\\", "/").rsplit("/", 1)[-1]
    name = "".join(ch for ch in name if ch.isprintable()).strip()
    if name in {"", ".", ".."}:
        name = fallback
    if len(name.encode("utf-8")) > MAX_NAME_BYTES:
        path = Path(name)
        suffix = path.suffix if len(path.suffix.encode("utf-8")) <= 20 else ""
        stem = name[: len(name) - len(suffix)] if suffix else name
        while stem and len((stem + suffix).encode("utf-8")) > MAX_NAME_BYTES:
            stem = stem[:-1]
        name = (stem.rstrip() or fallback) + suffix
    return name


def _unique_name(name, used):
    """Make `name` unique in one batch. Compare without letter case, because
    the macOS file system usually ignores letter case."""
    candidate = name
    path = Path(name)
    stem, suffix = (path.stem, path.suffix) if path.stem else (name, "")
    number = 2
    while candidate.casefold() in used:
        candidate = f"{stem}-{number}{suffix}"
        number += 1
    used.add(candidate.casefold())
    return candidate


def _new_batch(workspace):
    root = initialize_workspace(workspace)
    parent = ensure_directory(root / "attachments")
    stamp = time.strftime("%Y%m%dT%H%M%S", time.gmtime())
    while True:
        folder = parent / f"{stamp}-{secrets.token_hex(3)}"
        try:
            folder.mkdir(mode=0o700)
        except FileExistsError:
            continue
        return folder


def _create(path):
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    return os.fdopen(os.open(path, flags, 0o600), "wb")


def _read_item(workspace, index, item, remaining):
    """Return ("reference", result) or ("copy", source, name) or ("data", bytes, name)."""
    if not isinstance(item, dict):
        raise AttachmentError(f"Attachment {index + 1} is not valid.")
    if "path" in item:
        raw = item["path"]
        if not isinstance(raw, str) or not raw:
            raise AttachmentError(f"Attachment {index + 1} has no file path.")
        path = Path(raw).expanduser()
        if not path.is_absolute():
            raise AttachmentError(f"The attachment path must be absolute: {raw}")
        try:
            resolved = path.resolve(strict=True)
            info = resolved.stat()
        except FileNotFoundError:
            raise AttachmentError(f"The file does not exist: {raw}") from None
        except OSError as e:
            raise AttachmentError(f"Mash cannot read the file: {raw} ({e.strerror or e})") from None
        if resolved == workspace:
            raise AttachmentError("You cannot attach the project folder itself.")
        if resolved.is_relative_to(workspace):
            relative = resolved.relative_to(workspace).as_posix()
            return ("reference", {"path": relative, "name": resolved.name, "copied": False,
                                  "folder": stat.S_ISDIR(info.st_mode)})
        if stat.S_ISDIR(info.st_mode):
            raise AttachmentError(f"Mash can attach a folder only if it is in the project. Attach the files in the folder: {raw}")
        if not stat.S_ISREG(info.st_mode):
            raise AttachmentError(f"Mash can attach only regular files: {raw}")
        return ("copy", resolved, safe_name(path.name))
    if "data" in item:
        data = item["data"]
        if not isinstance(data, str):
            raise AttachmentError(f"Attachment {index + 1} has data that is not valid.")
        limit = MAX_DATA_BYTES if remaining is None else remaining
        error = (f"The pasted file is too large. The limit is {MAX_DATA_BYTES // (1024 * 1024)} MB."
                 if remaining is None else "The attachments are too large.")
        if len(data) > 4 * ((limit + 2) // 3):
            raise AttachmentError(error)
        try:
            body = base64.b64decode(data, validate=True)
        except (binascii.Error, ValueError):
            raise AttachmentError(f"Attachment {index + 1} has data that is not valid.") from None
        if len(body) > limit:
            raise AttachmentError(error)
        return ("data", body, safe_name(item.get("name"), "pasted-file"))
    raise AttachmentError(f"Attachment {index + 1} has no file path and no data.")


def stage_attachments(workspace, items, *, max_total_bytes=None):
    """Prepare the attachments of one message.

    `workspace` is the resolved project folder. Each item is `{"path": ABS}`
    or `{"name": NAME, "data": BASE64}`. The result has one entry for each
    item, in the same order: `{"path", "absolute", "name", "copied", "folder"}`.
    `path` is relative to the workspace, with `/` separators. If one item
    fails, mash removes the copies of this request and raises AttachmentError.
    Phone uploads use a total decoded byte limit in place of the desktop
    limit for each pasted file.
    """
    workspace = Path(workspace)
    if not isinstance(items, list) or not items:
        raise AttachmentError("The attachment list must contain one or more files.")
    if len(items) > MAX_ITEMS:
        raise AttachmentError(f"Mash cannot attach more than {MAX_ITEMS} files at one time.")
    plans = []
    remaining = max_total_bytes
    for i, item in enumerate(items):
        plan = _read_item(workspace, i, item, remaining)
        if remaining is not None and plan[0] == "data":
            remaining -= len(plan[1])
        plans.append(plan)
    results = [None] * len(plans)
    batch = None
    used = set()
    try:
        for i, plan in enumerate(plans):
            if plan[0] == "reference":
                results[i] = plan[1]
                continue
            if batch is None:
                batch = _new_batch(workspace)
            kind, source, name = plan
            name = _unique_name(name, used)
            target = batch / name
            try:
                with _create(target) as out:
                    if kind == "copy":
                        with open(source, "rb") as src:
                            shutil.copyfileobj(src, out, 1024 * 1024)
                    else:
                        out.write(source)
            except OSError as e:
                what = str(source) if kind == "copy" else name
                raise AttachmentError(f"Mash cannot copy the file: {what} ({e.strerror or e})") from None
            relative = target.relative_to(workspace).as_posix()
            results[i] = {"path": relative, "absolute": str(target), "name": name, "copied": True, "folder": False}
    except BaseException:
        if batch is not None:
            shutil.rmtree(batch, ignore_errors=True)
        raise
    for result in results:
        result.setdefault("absolute", str(workspace / result["path"]))
    return results
