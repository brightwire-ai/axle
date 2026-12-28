"""memory_notes.py keeps target daily notes (#1264)."""

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import memory_notes  # noqa: E402


class MemoryNotes(unittest.TestCase):
    def test_existing_daily_note_is_kept_and_a_new_day_is_imported(self):
        with tempfile.TemporaryDirectory() as tmp:
            stage = Path(tmp)
            note = stage / "workspace/personas/main/memory/2026-11-01.md"
            note.parent.mkdir(parents=True)
            note.write_text("source day")
            fresh = stage / "workspace/memory/2026-11-03.md"
            fresh.parent.mkdir(parents=True)
            fresh.write_text("new day")
            (stage / "workspace/MEMORY.md").write_text("standing")
            (stage / "workspace/DREAMS.md").write_text("source dreams")
            kept = memory_notes.retain_existing(
                stage,
                {
                    "workspace/personas/main/memory/2026-11-01.md",
                    "workspace/DREAMS.md",
                },
            )
            self.assertEqual(
                kept,
                [
                    "workspace/DREAMS.md",
                    "workspace/personas/main/memory/2026-11-01.md",
                ],
            )
            self.assertFalse(note.exists())
            self.assertEqual(
                (
                    stage / "workspace/personas/main/memory/2026-11-01.md.source"
                ).read_text(),
                "source day",
            )
            self.assertEqual(fresh.read_text(), "new day")
            self.assertEqual((stage / "workspace/MEMORY.md").read_text(), "standing")
            self.assertFalse((stage / "website/dev/index.html").exists())


if __name__ == "__main__":
    unittest.main()
