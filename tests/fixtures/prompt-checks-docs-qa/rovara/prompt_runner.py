"""The AI behaviour checks runner (Rovara): reads the frozen inputs, makes Docs Q&A answer each one, writes what it printed.

  ROVARA_EVAL_IDS=ai1 ROVARA_EVAL_RUNS=3 python3 rovara/prompt_runner.py
Reads .rovara/prompt-cases.json and writes .rovara/prompt-answers.json ({"<id>": {"runs": [{"printed": ..., "calls": 1}]}}). The model's own answer is read by Rovara at the model bridge. Standard library only.
"""
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from docsqa.answer import answer  # noqa: E402


def main() -> None:
    ids = [item for item in os.environ.get("ROVARA_EVAL_IDS", "").split(",") if item]
    runs = int(os.environ.get("ROVARA_EVAL_RUNS", "1"))
    base_url = os.environ.get("ANTHROPIC_BASE_URL", "")
    if not base_url:
        raise SystemExit("no model address: Rovara's check round sets ANTHROPIC_BASE_URL")
    cases = {case["id"]: case["input"] for case in json.loads((ROOT / ".rovara" / "prompt-cases.json").read_text(encoding="utf-8"))["cases"]}
    out = {case_id: {"runs": [{"printed": answer(cases[case_id], base_url, os.environ.get("ANTHROPIC_API_KEY", "")), "calls": 1} for _ in range(runs)]} for case_id in ids}
    target = ROOT / ".rovara" / "prompt-answers.json"
    target.parent.mkdir(exist_ok=True)
    target.write_text(json.dumps(out), encoding="utf-8")


if __name__ == "__main__":
    main()
