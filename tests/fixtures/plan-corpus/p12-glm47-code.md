```agentx-plan
{
  "schemaVersion": 1,
  "title": "Add comment to calc.py and run tests",
  "why": [
    {
      "text": "Add a one-line comment 'No-setup check L6 1206.' at top of app/calc.py and run test suite.",
      "author": "person"
    }
  ],
  "claims": [
    {
      "id": "1",
      "text": "Comment 'No-setup check L6 1206.' is at top of app/calc.py",
      "evidence": [
        {
          "kind": "code",
          "path": "repo/e2e-known-failing/app/calc.py",
          "startLine": 1,
          "endLine": 1,
          "anchor": "def add(a: int, b: int) -> int:",
          "note": "Current first line is a function definition; comment must precede it"
        },
        {
          "kind": "sketch",
          "language": "python",
          "code": "# No-setup check L6 1206.\ndef add(a: int, b: int) -> int:\n    return a + b",
          "note": "Proposed first line of file"
        }
      ],
      "children": [
        {
          "id": "1.1",
          "text": "Comment is valid Python comment syntax",
          "evidence": [
            {
              "kind": "sketch",
              "language": "python",
              "code": "# No-setup check L6 1206.",
              "note": "Python comments start with #"
            }
          ]
        }
      ]
    },
    {
      "id": "2",
      "text": "Test suite runs via 'uv run pytest' command",
      "evidence": [
        {
          "kind": "code",
          "path": "repo/e2e-known-failing/README.md",
          "startLine": 12,
          "endLine": 13,
          "anchor": "uv run pytest",
          "note": "Project documentation shows test command"
        }
      ]
    },
    {
      "id": "3",
      "text": "Existing function definitions in calc.py are unchanged",
      "evidence": [
        {
          "kind": "code",
          "path": "repo/e2e-known-failing/app/calc.py",
          "startLine": 1,
          "endLine": 9,
          "anchor": "def add(a: int, b: int) -> int:",
          "note": "All three functions must remain exactly as-is"
        }
      ],
      "children": [
        {
          "id": "3.1",
          "text": "Functions are importable and run correctly",
          "evidence": [
            {
              "kind": "code",
              "path": "repo/e2e-known-failing/app/calc.py",
              "startLine": 1,
              "endLine": 9,
              "anchor": "def add(a: int, b: int) -> int:",
              "note": "Python module must remain valid and importable"
            }
          ]
        }
      ]
    }
  ],
  "notChanging": [
    "Function definitions in app/calc.py (add, multiply, slugify)",
    "Test files and test behavior",
    "Project configuration (pyproject.toml, uv.lock)",
    "Any other files in the repository"
  ],
  "filesChanged": [
    "repo/e2e-known-failing/app/calc.py"
  ],
  "risks": [
    "None"
  ],
  "decisions": [],
  "expectedTestChanges": [
    {
      "test": "tests/test_calc.py",
      "change": "skip",
      "reason": "Adding a comment to app/calc.py is a documentation-only change that does not affect function behavior. The tests will continue to run and produce the same results. No test assertions need updating."
    }
  ],
  "checks": {
    "checks": [
      {
        "label": "File has required comment",
        "kind": "file-contains",
        "cwd": "repo/e2e-known-failing",
        "path": "app/calc.py",
        "text": "No-setup check L6 1206.",
        "proves": ["1"],
        "expectOnBase": "fail"
      },
      {
        "label": "Comment uses correct Python syntax",
        "kind": "file-contains",
        "cwd": "repo/e2e-known-failing",
        "path": "app/calc.py",
        "text": "# No-setup check L6 1206.",
        "proves": ["1.1"],
        "expectOnBase": "fail"
      },
      {
        "label": "Functions unchanged in calc.py",
        "kind": "file-contains",
        "cwd": "repo/e2e-known-failing",
        "path": "app/calc.py",
        "text": "def add(a: int, b: int) -> int:",
        "proves": ["3"],
        "expectOnBase": "pass"
      },
      {
        "label": "Only calc.py changed in repo",
        "cwd": "repo/e2e-known-failing",
        "executable": "awk",
        "args": [
          "BEGIN{changed=0} /^app\\/calc\\.php?$/{changed++} END{exit changed==1?0:1}"
        ],
        "proves": ["nc1", "nc2", "nc3", "nc4"],
        "expectOnBase": "pass"
      },
      {
        "label": "Verify Python module is valid",
        "cwd": "repo/e2e-known-failing",
        "executable": "python3",
        "args": [
          "-c",
          "from app.calc import add, multiply, slugify"
        ],
        "proves": ["3.1"],
        "expectOnBase": "pass"
      },
      {
        "label": "Run test suite via uv run pytest",
        "cwd": "repo/e2e-known-failing",
        "executable": "uv",
        "args": [
          "run",
          "pytest"
        ],
        "timeoutSeconds": 600,
        "proves": ["2"],
        "expectOnBase": "pass"
      }
    ],
    "none_reason": null
  }
}
```