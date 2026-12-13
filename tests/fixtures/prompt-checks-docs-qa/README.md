# prompt-checks-docs-qa (Docs Q&A)

A small stand-in for a customer's AI feature, for proving "AI behaviour checks" on beta (PROMPT-CHECKS-DESIGN-1213, section 7): a Python help-centre assistant that picks the `TOP_K` most relevant of 20 local help pages
and asks an Anthropic model to answer from them. It has a golden file of 6 question and answer pairs (`golden/qa.jsonl`), so the plan's inputs come from "your golden file" and the recorded answer is shown beside old and new.
Python 3.9 or newer, standard library only. Every page and number in it is made up.

| What | Where |
|---|---|
| Retrieval (`TOP_K`), the system prompt, the model call | `docsqa/answer.py` |
| The help pages | `docs/*.txt` |
| The golden file | `golden/qa.jsonl` |
| The runner Rovara runs on the old and the new code | `rovara/prompt_runner.py` |
| A fake Anthropic endpoint (offline demos and tests) | `fake/anthropic.py` |

## The two demo tasks

- "Answer in at most 3 sentences and cite the page name": change `SYSTEM_PROMPT`.
- "Change top-k from 3 to 1": change `TOP_K`. A retrieval setting change is found by the static detector, and at least one guard should read unsteady or broke.

## The runner's contract

`ROVARA_EVAL_IDS=ai1 ROVARA_EVAL_RUNS=3 python3 rovara/prompt_runner.py` reads `.rovara/prompt-cases.json` and writes `.rovara/prompt-answers.json`
(`{"<id>": {"runs": [{"printed": "<the answer>", "calls": 1}]}}`). Rovara sets `ANTHROPIC_BASE_URL` and a placeholder key; the model's own answer is read at the model bridge.
