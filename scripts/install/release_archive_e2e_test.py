# Copyright 2026 Ix Infrastructure Inc.

"""Focused tests for cross-platform path reporting in the archive E2E harness."""

import importlib.util
import unittest
from pathlib import Path, PureWindowsPath


SCRIPT = Path(__file__).with_name("release-archive-e2e.py")
SPEC = importlib.util.spec_from_file_location("release_archive_e2e", SCRIPT)
assert SPEC is not None and SPEC.loader is not None
HARNESS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(HARNESS)


class RelativePathReportingTests(unittest.TestCase):
    def test_windows_relative_paths_use_forward_slashes(self):
        root = PureWindowsPath(r"C:\ix-home")
        path = root / "user-data" / "keep.txt"

        self.assertEqual(HARNESS.relative_posix_path(path, root), "user-data/keep.txt")


if __name__ == "__main__":
    unittest.main()
