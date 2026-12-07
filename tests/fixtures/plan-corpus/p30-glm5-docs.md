Now I have the correct lines. The file ends at line 284 with "Personal use. Not intended for commercial distribution."

```agentx-plan
{
  "schemaVersion": 1,
  "title": "Add setup proof line to README.md",
  "why": [
    {
      "text": "Beta proof of the saved setup: add one line at the end of README.md saying 'Setup proof: tasks install the saved setup.'",
      "author": "request"
    }
  ],
  "claims": [
    {
      "id": "1",
      "text": "README.md ends with the setup proof line",
      "evidence": [
        {
          "kind": "code",
          "path": "repo/sample-sales-app/README.md",
          "startLine": 284,
          "endLine": 284,
          "anchor": "Personal use. Not intended for commercial distribution.",
          "note": "Last line of the current README.md before change"
        }
      ],
      "children": [
        {
          "id": "1.1",
          "text": "New line is appended to README.md file"
        }
      ]
    }
  ],
  "notChanging": ["All other content in README.md remains unchanged"],
  "risks": ["None"],
  "decisions": [],
  "checks": {
    "checks": [
      {
        "label": "README.md ends with setup proof line",
        "cwd": "repo/sample-sales-app",
        "executable": "grep",
        "args": ["-q", "Setup proof: tasks install the saved setup.", "README.md"],
        "proves": ["1", "1.1"],
        "expectOnBase": "fail"
      },
      {
        "label": "Verify Python venv exists",
        "cwd": "repo/sample-sales-app",
        "executable": ".venv/bin/python",
        "args": ["-c", "import sys; print(sys.prefix)"],
        "proves": ["nc1"],
        "timeoutSeconds": 10,
        "expectOnBase": "pass"
      }
    ],
    "none_reason": null
  }
}
```