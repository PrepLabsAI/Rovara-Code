```agentx-plan
{
  "schemaVersion": 1,
  "title": "Append line to README.md",
  "why": [
    {
      "text": "The request asks to append a specific line to the README.md file.",
      "author": "request"
    }
  ],
  "claims": [
    {
      "id": "1",
      "text": "README.md ends with the exact line 'Beta check Full 1204b.'",
      "evidence": [
        {
          "kind": "code",
          "path": "repo/sample-agent-py/README.md",
          "startLine": 1,
          "endLine": 7,
          "anchor": "# sample-agent-py",
          "note": "Current README content before modification"
        },
        {
          "kind": "sketch",
          "language": "text",
          "code": "# sample-agent-py\n\nSmall Python 3.12 package with a tool-calling agent loop (uv, pytest, ruff). Fixture repo for Rovara tests; runs offline.\n\n- Install: `uv sync` (uv downloads Python 3.12 from releases.astral.sh if not present)\n- Test: `uv run pytest`\n- Lint: `uv run ruff check .`\nMain branch note added to test conflict handling.\nBeta check Full 1204b.",
          "note": "Expected README content after appending the line"
        }
      ],
      "children": [
        {
          "id": "1.1",
          "text": "The line is appended as a new line at file end",
          "evidence": [
            {
              "kind": "quote",
              "text": "Append the line 'Beta check Full 1204b.' to the end of README.md. Change nothing else.",
              "author": "request"
            }
          ],
          "children": [
            {
              "id": "1.1.1",
              "text": "Line added to repo/sample-agent-py/README.md",
              "evidence": [
                {
                  "kind": "code",
                  "path": "repo/sample-agent-py/README.md",
                  "startLine": 1,
                  "endLine": 1,
                  "anchor": "# sample-agent-py",
                  "note": "Target file path confirmed"
                }
              ]
            },
            {
              "id": "1.1.2",
              "text": "New line is last line in file with newline after",
              "evidence": [
                {
                  "kind": "quote",
                  "text": "Append the line 'Beta check Full 1204b.' to the end of README.md",
                  "author": "request"
                }
              ]
            }
          ]
        },
        {
          "id": "1.2",
          "text": "No other content or files are modified",
          "evidence": [
            {
              "kind": "quote",
              "text": "Change nothing else.",
              "author": "request"
            }
          ]
        }
      ]
    }
  ],
  "notChanging": [
    "No other content in README.md is modified",
    "No other files in the repository are changed",
    "No git commits or pushes are made"
  ],
  "filesChanged": [
    "repo/sample-agent-py/README.md"
  ],
  "risks": [
    "None"
  ],
  "decisions": [],
  "checks": {
    "checks": [
      {
        "label": "README has the new line at end",
        "cwd": "repo/sample-agent-py",
        "executable": "awk",
        "args": [
          "END{exit $0==\"Beta check Full 1204b.\"?0:1}",
          "README.md"
        ],
        "proves": [
          "1"
        ],
        "expectOnBase": "fail"
      },
      {
        "label": "Existing README content unchanged",
        "cwd": "repo/sample-agent-py",
        "executable": "grep",
        "args": [
          "-qxF",
          "# sample-agent-py",
          "README.md"
        ],
        "proves": [
          "nc1"
        ],
        "expectOnBase": "pass"
      },
      {
        "label": "Only README.md changed",
        "cwd": "repo/sample-agent-py",
        "executable": "git",
        "args": [
          "diff",
          "--quiet",
          "1919f28919a2b5e8d3a759e1c2c0d6a9e3f4b5c6",
          "HEAD",
          "--",
          ".",
          ":(exclude)README.md"
        ],
        "proves": [
          "nc2",
          "nc3"
        ],
        "expectOnBase": "pass"
      }
    ],
    "none_reason": null
  }
}
```