```agentx-plan
{
  "schemaVersion": 1,
  "title": "Add Running checks section to README.md",
  "why": [
    {
      "text": "Add a 'Running checks' section to README.md explaining how to run tests with uv",
      "author": "request"
    }
  ],
  "claims": [
    {
      "id": "1",
      "text": "README.md ends with a Running checks section",
      "evidence": [
        {
          "kind": "code",
          "path": "repo/sample-agent-py/README.md",
          "startLine": 1,
          "endLine": 8,
          "anchor": "# sample-agent-py",
          "note": "Current README ends with existing commands but no dedicated Running checks section"
        }
      ],
      "children": [
        {
          "id": "1.1",
          "text": "The section explains running tests with uv",
          "evidence": [
            {
              "kind": "code",
              "path": "repo/sample-agent-py/README.md",
              "startLine": 6,
              "endLine": 6,
              "anchor": "- Test: `uv run pytest`",
              "note": "Current docs show uv run pytest is the test command"
            },
            {
              "kind": "code",
              "path": "repo/sample-agent-py/pyproject.toml",
              "startLine": 18,
              "endLine": 19,
              "anchor": "[tool.pytest.ini_options]",
              "note": "pytest is configured in pyproject.toml"
            }
          ]
        }
      ]
    }
  ],
  "notChanging": [
    "Existing content in README.md",
    "Project configuration in pyproject.toml",
    "Existing test files and test commands"
  ],
  "risks": [
    "None"
  ],
  "decisions": []
}
```