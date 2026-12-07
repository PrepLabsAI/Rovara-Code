```agentx-plan
{
  "schemaVersion": 1,
  "title": "Append 'Beta check Full 1203.' to README.md",
  "why": [
    {
      "text": "Append the line \"Beta check Full 1203.\" to the end of README.md. Change nothing else.",
      "author": "request"
    }
  ],
  "claims": [
    {
      "id": "1",
      "text": "README.md ends with the line: Beta check Full 1203.",
      "children": [
        {
          "id": "1.1",
          "text": "The line is appended as a new final line, preserving existing text."
        },
        {
          "id": "1.2",
          "text": "A trailing newline remains after the appended line."
        },
        {
          "id": "1.3",
          "text": "Target file is sample-agent-py/README.md at repository root.",
          "evidence": [
            {
              "kind": "code",
              "path": "repo/sample-agent-py/README.md",
              "startLine": 1,
              "endLine": 8,
              "anchor": "# sample-agent-py",
              "note": "Shows current README content and last line before appending."
            }
          ]
        }
      ]
    },
    {
      "id": "2",
      "text": "No other files or README content change besides the new line."
    },
    {
      "id": "3",
      "text": "After change, tests and lints can run normally (pytest, ruff)."
    }
  ],
  "notChanging": [
    "All files except README.md remain unchanged.",
    "Existing README.md lines remain exactly as they are."
  ],
  "risks": [
    "Merge conflict if README.md changes concurrently on another branch.",
    "Trailing newline could be omitted accidentally; ensure it is present."
  ],
  "decisions": []
}
```