"""Mash: Multi Agent Super Harness."""
import sys

__version__ = "0.1.11"
# Mash uses tomllib and other Python 3.11 features. Give a clear message
# before an older interpreter fails on an import, for example in `mash serve`.
if sys.version_info < (3, 11):
    raise SystemExit(f"mash needs Python 3.11 or later. This Python is {sys.version.split()[0]} "
                     f"({sys.executable}). Set MASH_PYTHON to a newer interpreter for the desktop app.")
