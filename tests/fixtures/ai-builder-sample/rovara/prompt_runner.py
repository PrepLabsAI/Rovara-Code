"""The AI behaviour checks runner (Rovara). Reads the frozen inputs, makes the support agent answer each one, writes what it printed.

Rovara runs this on the base commit and on the change, in a sealed round, once per input:
  ROVARA_EVAL_IDS=ai1 ROVARA_EVAL_RUNS=3 python3 rovara/prompt_runner.py
It reads .rovara/prompt-cases.json ({"cases": [{"id", "input"}]}) and writes .rovara/prompt-answers.json:
  {"<id>": {"runs": [{"printed": "<what the agent returned>", "calls": <model calls this run made>}]}}
The model's own answer is taken by Rovara at the model bridge, never from this file. Standard library only (no PyYAML).
"""
import json
import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from deskbot.agent import DeskAgent  # noqa: E402
from deskbot.vertex_client import GeminiApiClient, VertexClient, metadata_token_provider  # noqa: E402


def model_name() -> str:
    if os.environ.get("DESKBOT_MODEL"):
        return os.environ["DESKBOT_MODEL"]
    found = re.search(r"^model:\s*(\S+)", (ROOT / "evals" / "config.yaml").read_text(encoding="utf-8"), re.MULTILINE)
    return found.group(1) if found else "gemini-2.5-flash"


def make_client(env):
    model = model_name()
    if env.get("GOOGLE_GEMINI_BASE_URL"):
        return GeminiApiClient(env["GOOGLE_GEMINI_BASE_URL"], model, env.get("GEMINI_API_KEY") or env.get("GOOGLE_API_KEY", ""))
    project = env.get("GOOGLE_CLOUD_PROJECT", "sample-project-1")
    location = env.get("GOOGLE_CLOUD_LOCATION", "us-central1")
    if env.get("GOOGLE_VERTEX_BASE_URL"):
        return VertexClient(project, location, model, env["GOOGLE_VERTEX_BASE_URL"], token_provider=metadata_token_provider(env.get("GCE_METADATA_HOST", "")), api_version="v1beta1")
    if env.get("VERTEX_API_ENDPOINT"):
        return VertexClient(project, location, model, env["VERTEX_API_ENDPOINT"], token_provider=lambda: "placeholder-token")
    raise SystemExit("no model address: Rovara's check round sets GOOGLE_GEMINI_BASE_URL or GOOGLE_VERTEX_BASE_URL")


def main() -> None:
    ids = [item for item in os.environ.get("ROVARA_EVAL_IDS", "").split(",") if item]
    runs = int(os.environ.get("ROVARA_EVAL_RUNS", "1"))
    cases = {case["id"]: case["input"] for case in json.loads((ROOT / ".rovara" / "prompt-cases.json").read_text(encoding="utf-8"))["cases"]}
    agent = DeskAgent(make_client(os.environ))
    out = {}
    for case_id in ids:
        rows = []
        for _ in range(runs):
            rows.append({"printed": agent.answer(cases[case_id]), "calls": 1})
        out[case_id] = {"runs": rows}
    target = ROOT / ".rovara" / "prompt-answers.json"
    target.parent.mkdir(exist_ok=True)
    target.write_text(json.dumps(out), encoding="utf-8")


if __name__ == "__main__":
    main()
