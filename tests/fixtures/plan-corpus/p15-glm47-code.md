I need to fix the plan to ensure the "notChanging" items are covered by checks. Since this is a simple documentation change (adding a comment), the notChanging items can be covered by file checks that verify existing lines remain in the file.

```agentx-plan
{
  "schemaVersion": 1,
  "title": "Add comment to calc.py and run tests",
  "why": [
    {
      "text": "Add a one-line comment at the top of the main source file saying 'No-setup check L6 rerun 1206.' Run the project's full test suite.",
      "author": "Task request"
    }
  ],
  "claims": [
    {
      "id": "1",
      "text": "Comment 'No-setup check L6 rerun 1206.' added at top of calc.py",
      "evidence": [
        {
          "kind": "sketch",
          "language": "python",
          "code": "# No-setup check L6 rerun 1206.\ndef add(a: int, b: int) -> int:\n    return a + b",
          "note": "First line of calc.py after change"
        },
        {
          "kind": "code",
          "path": "repo/e2e-known-failing/app/calc.py",
          "startLine": 1,
          "endLine": 1,
          "anchor": "def add(a: int, b: int) -> int:",
          "note": "Currently first line of calc.py with no comment"
        }
      ]
    },
    {
      "id": "2",
      "text": "Full test suite runs with pytest",
      "evidence": [
        {
          "kind": "code",
          "path": "repo/e2e-known-failing/pyproject.toml",
          "startLine": 11,
          "endLine": 13,
          "anchor": "[tool.pytest.ini_options]",
          "note": "pytest configured in project"
        },
        {
          "kind": "code",
          "path": "repo/e2e-known-failing/tests/test_calc.py",
          "startLine": 1,
          "endLine": 29,
          "anchor": "import random",
          "note": "Test file with 5 tests including known-broken and flaky"
        }
      ]
    }
  ],
  "notChanging": [
    "All test logic and assertions remain unchanged",
    "Function implementations (add, multiply, slugify) stay as-is"
  ],
  "filesChanged": [
    "repo/e2e-known-failing/app/calc.py"
  ],
  "risks": [
    "None"
  ],
  "decisions": [],
  "checks": {
    "checks": [
      {
        "label": "calc.py has the new comment",
        "kind": "file-contains",
        "cwd": "repo/e2e-known-failing",
        "path": "app/calc.py",
        "text": "# No-setup check L6 rerun 1206.",
        "proves": [
          "1"
        ],
        "expectOnBase": "fail"
      },
      {
        "label": "add function unchanged",
        "kind": "file-contains",
        "cwd": "repo/e2e-known-failing",
        "path": "app/calc.py",
        "text": "def add(a: int, b: int) -> int:",
        "proves": [
          "nc2"
        ],
        "expectOnBase": "pass"
      },
      {
        "label": "test file unchanged",
        "kind": "file-contains",
        "cwd": "repo/e2e-known-failing",
        "path": "tests/test_calc.py",
        "text": "def test_add():",
        "proves": [
          "nc1"
        ],
        "expectOnBase": "pass"
      },
      {
        "label": "Full test suite runs with pytest",
        "cwd": "repo/e2e-known-failing",
        "executable": "uvx",
        "args": [
          "pytest",
          "-v"
        ],
        "timeoutSeconds": 120,
        "proves": [
          "2"
        ],
        "expectOnBase": "pass"
      }
    ],
    "none_reason": null
  }
}
```