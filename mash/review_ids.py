"""Reserve finding IDs from accepted reviewer logs for the next prompt."""
import re

OPEN_LISTS = ("List of blockers", "Non-blocking feedback")
CLOSED_LIST = "Closed findings"
SECTIONS = (*OPEN_LISTS, CLOSED_LIST)
ID = r"[BN][1-9][0-9]*"
ID_TOKEN = re.compile(rf"^(?:\*\*)?({ID})(?:\*\*)?(?=$|[ \t:|.\-–—])")
STRUCTURED = re.compile(rf"^({ID}) \| (\S.*)$")
OLD_SEPARATOR = re.compile(r"^\s*(?::|--?|[.–—])\s*")
DISPOSITION = re.compile(r"^(?:Verified|Withdrawn|User decision)(?:\s*\|\s*\S.*|[ \t]+(?:--?|[–—])[ \t]+\S.*)?$")
HEADING = re.compile(r"^(#{1,6})(?:[ \t]+(.*)|$)")
MARKER = re.compile(r"^(?:[-*+]|[0-9]+[.)])([ \t]+|$)(.*)$")
SUPPORTED_MARKER = re.compile(r"^(?:[-*]|[0-9]+\.)[ \t]+")
FENCE = re.compile(r"^(`{3,}(?!`)(?![^`]*`)|~{3,})")


def _indent(line):
    """Count columns before content. Tabs advance to the next tab stop."""
    width = 0
    for char in line:
        if char not in " \t":
            break
        width += 1 if char == " " else 4 - width % 4
    return width


def _blocks(text):
    """Yield visible block starts. Keep list children out of top-level entries."""
    fence = None
    lists = []
    for raw in text.replace("\r\n", "\n").split("\n"):
        content = raw.lstrip(" \t")
        indent = _indent(raw)
        if fence:
            delimiter, base = fence
            if not content or indent >= base:
                if indent <= base + 3 and re.fullmatch(
                    re.escape(delimiter) + re.escape(delimiter[0]) + r"*[ \t]*", content,
                ):
                    fence = None
                continue
            fence = None  # An outdent ends the list container of this fence.
        if not content:
            continue
        while lists and indent < lists[-1]:
            lists.pop()
        base = lists[-1] if lists else 0
        if content.startswith(">"):
            continue
        if indent >= base + 4:
            continue
        opening = FENCE.match(content)
        if opening:
            fence = opening[1], base
            continue
        marker = MARKER.match(content)
        if marker:
            marker_width = marker.start(1)
            padding = _indent(" " * (indent + marker_width) + marker[1]) - indent - marker_width
            list_indent = indent + marker_width + (padding if 1 <= padding <= 4 else 1)
            lists.append(list_indent)
            inline_fence = FENCE.match(marker[2]) if padding <= 4 else None
            if inline_fence:
                fence = inline_fence[1], list_indent
            if not base and padding <= 4 and not inline_fence and not marker[2].startswith(">"):
                yield "bullet" if SUPPORTED_MARKER.match(content) else "other bullet", marker[2].strip(), indent
            continue
        if base:
            continue
        heading = HEADING.fullmatch(content)
        if heading:
            title = re.sub(r"(?:^|[ \t]+)#+[ \t]*$", "", heading[2] or "").strip()
            yield len(heading[1]), title, indent
        else:
            yield "text", content.strip(), indent
    if fence:
        yield "broken fence", "", 0


def _open_id(kind, title, indent):
    if kind == 3 and indent == 0 and (match := STRUCTURED.fullmatch(title)):
        return match[1], True
    match = ID_TOKEN.match(title)
    if not match:
        return None, False
    suffix = title[match.end():].strip()
    return match[1], not suffix or bool(OLD_SEPARATOR.match(suffix))


def _closure_id(title):
    key, pipe, disposition = title.partition("|")
    if pipe and re.fullmatch(ID, key.strip()):
        return key.strip(), bool(DISPOSITION.fullmatch(disposition.strip()))
    match = ID_TOKEN.match(title)
    return (match[1] if match else None), False


def review_ids(text):
    """Return (reserved IDs, complete). Keep known IDs from damaged sections."""
    sections = {}
    selected = None
    complete = bool(text.strip())
    for kind, title, indent in _blocks(text):
        if kind in (1, 2):
            if selected is not None and (kind == 1 or title not in (*SECTIONS, "Message to implementer")):
                complete = False
            selected = None
            if kind == 2 and title in SECTIONS:
                selected = []
                sections.setdefault(title, []).append(selected)
        elif selected is not None:
            selected.append((kind, title, indent))

    reserved = set()
    for name in SECTIONS:
        copies = sections.get(name, [])
        if len(copies) != 1 and (copies or name in OPEN_LISTS):
            complete = False
        for blocks in copies:
            if len(blocks) == 1 and blocks[0][:2] == ("text", "None"):
                continue
            item = False
            heading_entry = False
            for kind, title, indent in blocks:
                if name == CLOSED_LIST:
                    key, valid = _closure_id(title) if kind in ("bullet", "other bullet") else (None, False)
                    valid = valid and kind == "bullet"
                elif heading_entry and kind in ("bullet", "other bullet", "text", 4, 5, 6):
                    continue
                elif kind in (3, "bullet", "other bullet"):
                    key, valid = _open_id(kind, title, indent)
                    valid = valid and kind != "other bullet"
                    heading_entry = kind == 3 and valid
                elif item and (kind in (4, 5, 6) or (kind == "text" and title != "None")):
                    continue
                else:
                    key, valid = None, False
                if key:
                    reserved.add(key)
                item = valid
                complete = complete and valid
            if not blocks:
                complete = False
    return reserved, complete


def _increment(digits):
    # Work on decimal text so an unusually long ID cannot break prompt rendering.
    prefix = digits.rstrip("9")
    carried = "0" * (len(digits) - len(prefix))
    return prefix[:-1] + str(int(prefix[-1]) + 1) + carried if prefix else "1" + carried


def next_finding_ids(conversation):
    largest = {"B": "0", "N": "0"}
    complete = True
    for turn in conversation.data["accepted_turns"]:
        if turn["role"] != "reviewer":
            continue
        path = conversation.log_path(turn["turn_number"], "reviewer")
        try:
            if path.is_symlink() or not path.is_file():
                complete = False
                continue
            reserved, readable = review_ids(path.read_bytes().decode("utf-8"))
        except (OSError, UnicodeError):
            complete = False
            continue
        complete = complete and readable
        for key in reserved:
            prefix, digits = key[0], key[1:]
            old = largest[prefix]
            if (len(digits), digits) > (len(old), old):
                largest[prefix] = digits
    return _increment(largest["B"]), _increment(largest["N"]), complete
