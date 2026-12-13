"""Docs Q&A: pick the TOP_K most relevant help pages for a question, ask the model to answer from them, return its text."""
import json
import os
import re
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DOCS = ROOT / "docs"
MODEL = "claude-haiku-4-5"
TOP_K = 3
SYSTEM_PROMPT = "You answer questions about the product from the help pages given. Answer in plain sentences and name the page you used. If the pages do not say, say you do not know."


def words(text: str) -> set:
    return set(re.findall(r"[a-z0-9]+", text.lower()))


def top_pages(question: str, k: int = TOP_K) -> list:
    asked = words(question)
    scored = sorted(((len(asked & words(path.read_text(encoding="utf-8"))), path) for path in DOCS.glob("*.txt")), key=lambda item: (-item[0], item[1].name))
    return [path for score, path in scored[:k] if score > 0]


def build_request(question: str) -> dict:
    pages = "\n\n".join(f"[{path.stem}]\n{path.read_text(encoding='utf-8').strip()}" for path in top_pages(question))
    return {"model": MODEL, "max_tokens": 400, "temperature": 0, "system": SYSTEM_PROMPT, "messages": [{"role": "user", "content": f"Help pages:\n{pages or '(none)'}\n\nQuestion: {question}"}]}


def answer(question: str, base_url: str, api_key: str) -> str:
    request = urllib.request.Request(f"{base_url.rstrip('/')}/v1/messages", data=json.dumps(build_request(question)).encode("utf-8"), headers={"content-type": "application/json", "x-api-key": api_key, "anthropic-version": "2023-06-01"})
    with urllib.request.urlopen(request, timeout=60) as response:
        body = json.loads(response.read().decode("utf-8"))
    return "".join(part.get("text", "") for part in body.get("content", []) if part.get("type") == "text")
