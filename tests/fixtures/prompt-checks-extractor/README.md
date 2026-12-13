# prompt-checks-extractor (Extractor)

A small stand-in for a customer's AI feature, for proving "AI behaviour checks" on beta (PROMPT-CHECKS-DESIGN-1213, section 7): a TypeScript invoice extractor that asks an OpenAI-compatible model to call one tool
(`record_invoice`) and returns the tool's arguments. No eval set and no golden files, so the plan card shows drafted inputs and exact rules (`json_valid`, `contains`) and needs no judge. Node 22 or newer, no packages.
Every name and number in it is made up.

| What | Where |
|---|---|
| The extractor: the prompt, the tool definition and its JSON schema, the model call | `src/extract.ts` |
| The runner Rovara runs on the old and the new code | `rovara/prompt_runner.ts` (`node --experimental-strip-types rovara/prompt_runner.ts`) |
| A fake OpenAI endpoint that obeys the tool schema (offline demos and tests) | `fake/openai.mjs` |

## The two demo tasks

- "Add a `currency` field to the extracted invoice": change the tool schema (`src/extract.ts`, `INVOICE_TOOL`) and the system prompt line that names the fields.
- "Switch the model id": change `MODEL` in `src/extract.ts`. The old side runs the old model and the new side the new one.

## The runner's contract

`ROVARA_EVAL_IDS=ai1 ROVARA_EVAL_RUNS=3 node --experimental-strip-types rovara/prompt_runner.ts` reads `.rovara/prompt-cases.json` and writes `.rovara/prompt-answers.json`
(`{"<id>": {"runs": [{"printed": "<the tool arguments as JSON>", "calls": 1}]}}`). The model's own answer is read by Rovara at the model bridge.
