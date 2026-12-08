"""Shared fixtures."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from aulve_engine import synth


@pytest.fixture(scope="session")
def clip_set(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, dict[str, dict[str, Any]]]:
    """The M2 synthetic set (section 7.1) with its truth, in a path with Chinese characters and spaces."""
    folder = tmp_path_factory.mktemp("synth") / "合成 素材"
    return folder, synth.make_analysis_clips(folder)
