```agentx-plan
{
  "schemaVersion": 1,
  "title": "Add M1 beta proof line to README.md",
  "why": [
    {
      "text": "Add one line 'M1 beta proof 2026-11-29' to the end of README.md. Change nothing else.",
      "author": "request"
    }
  ],
  "claims": [
    {
      "id": "1",
      "text": "README.md ends with the line 'M1 beta proof 2026-11-29'",
      "evidence": [
        {
          "kind": "code",
          "path": "repo/sample-sales-app/README.md",
          "startLine": 282,
          "endLine": 284,
          "anchor": "## License",
          "note": "File currently ends at line 256 with 'Personal use. Not intended for commercial distribution.'"
        }
      ]
    }
  ],
  "notChanging": [
    "All existing content of README.md remains unchanged"
  ],
  "risks": [
    "None"
  ],
  "decisions": [],
  "checks": {
    "checks": [
      {
        "label": "README.md contains the new line",
        "cwd": "repo/sample-sales-app",
        "executable": "grep",
        "args": [
          "-q",
          "M1 beta proof 2026-11-29",
          "README.md"
        ],
        "proves": [
          "1"
        ],
        "expectOnBase": "fail"
      }
    ],
    "none_reason": null
  }
}
```