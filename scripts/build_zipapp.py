#!/usr/bin/env python3
"""Build the mash command with the Python standard library."""
import shutil
import sys
import tempfile
import zipapp
from pathlib import Path

root = Path(__file__).resolve().parents[1]
# Optional argument: the output path. The desktop app bundles the backend this way.
out = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else root / "dist" / "mash"
out.parent.mkdir(parents=True, exist_ok=True)
with tempfile.TemporaryDirectory(prefix="mash-build-") as tmp:
    package = Path(tmp)
    shutil.copytree(root / "mash", package / "mash", ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    shutil.copy2(root / "LICENSE", package / "LICENSE")
    (package / "__main__.py").write_text("from mash.cli import main\nraise SystemExit(main())\n")
    zipapp.create_archive(package, out, interpreter="/usr/bin/env python3", compressed=True)
out.chmod(0o755)
print(out)
