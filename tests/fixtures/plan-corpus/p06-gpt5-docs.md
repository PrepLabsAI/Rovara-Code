```agentx-plan
{
  "schemaVersion": 1,
  "title": "Add README offline note and verify agent.py module docstring",
  "why": [
    {
      "text": "Document the agent is offline and ensure agent.py has a clear one-line module docstring.",
      "author": "task request"
    }
  ],
  "claims": [
    {
      "id": "1",
      "text": "README contains: \"We'll keep the sample agent offline.\"",
      "evidence": [
        {
          "kind": "code",
          "path": "repo/sample-agent-py/README.md",
          "startLine": 1,
          "endLine": 7,
          "anchor": "# sample-agent-py",
          "note": "Current README content before appending the sentence."
        }
      ],
      "children": [
        {
          "id": "1.1",
          "text": "Change is a single new line appended to README.",
          "children": [
            {
              "id": "1.1.1",
              "text": "Edit repo/sample-agent-py/README.md at file end.",
              "evidence": [
                {
                  "kind": "sketch",
                  "language": "text",
                  "code": "We'll keep the sample agent offline.",
                  "note": "Exact line to append."
                }
              ]
            }
          ]
        }
      ]
    },
    {
      "id": "2",
      "text": "agent.py has a one-line module docstring at the top.",
      "children": [
        {
          "id": "2.1",
          "text": "First statement is a single-line triple-quoted docstring.",
          "children": [
            {
              "id": "2.1.1",
              "text": "In src/sample_agent/agent.py line 1.",
              "evidence": [
                {
                  "kind": "code",
                  "path": "repo/sample-agent-py/src/sample_agent/agent.py",
                  "startLine": 1,
                  "endLine": 6,
                  "anchor": "\"\"\"A tiny tool-calling agent loop with a scripted 'model' so it runs offline.\"\"\"",
                  "note": "Existing one-line module docstring."
                }
              ]
            }
          ]
        }
      ]
    }
  ],
  "notChanging": [
    "sample-agent-py unit tests still pass after this change.",
    "sample-agent-py ruff lint still passes after this change."
  ],
  "risks": [
    "uv or Python setup differences may cause unrelated failures.",
    "grep arguments containing quotes must be passed exactly as specified.",
    "Trailing newline differences in README should not affect matching."
  ],
  "decisions": [],
  "setupChanges": [
    {
      "id": "s1",
      "kind": "command",
      "area": "setup",
      "repo": "sample-agent-py",
      "line": "echo $UV_CACHE_DIR $UV_PYTHON_INSTALL_DIR",
      "reason": "Record UV cache and Python install dirs before any edits."
    },
    {
      "id": "s2",
      "kind": "command",
      "area": "setup",
      "repo": "sample-agent-py",
      "line": "uv sync",
      "reason": "Install and sync project dependencies before running checks."
    },
    {
      "id": "s3",
      "kind": "command",
      "area": "setup",
      "repo": "sample-agent-py",
      "line": "ls -a .agentx-cache",
      "reason": "List .agentx-cache contents for a baseline before edits."
    },
    {
      "id": "s4",
      "kind": "command",
      "area": "setup",
      "repo": "sample-agent-py",
      "line": "du -sh .agentx-cache",
      "reason": "Measure .agentx-cache size before edits."
    }
  ],
  "checks": {
    "checks": [
      {
        "label": "Unit tests (sample-agent-py)",
        "cwd": "repo/sample-agent-py",
        "executable": "uv",
        "args": [
          "run",
          "pytest",
          "--junitxml=reports/junit.xml"
        ],
        "timeoutSeconds": 600,
        "proves": [
          "nc1"
        ]
      },
      {
        "label": "Lint (ruff) sample-agent-py",
        "cwd": "repo/sample-agent-py",
        "executable": "uv",
        "args": [
          "run",
          "ruff",
          "check",
          "."
        ],
        "timeoutSeconds": 600,
        "proves": [
          "nc2"
        ]
      },
      {
        "label": "README contains offline sentence",
        "cwd": "repo/sample-agent-py",
        "executable": "grep",
        "args": [
          "-q",
          "We'll keep the sample agent offline.",
          "README.md"
        ],
        "timeoutSeconds": 600,
        "proves": [
          "1",
          "1.1",
          "1.1.1"
        ]
      },
      {
        "label": "agent.py contains a module docstring marker",
        "cwd": "repo/sample-agent-py",
        "executable": "grep",
        "args": [
          "-q",
          "\"\"\"",
          "src/sample_agent/agent.py"
        ],
        "timeoutSeconds": 600,
        "proves": [
          "2",
          "2.1",
          "2.1.1"
        ]
      }
    ],
    "none_reason": null
  }
}
```