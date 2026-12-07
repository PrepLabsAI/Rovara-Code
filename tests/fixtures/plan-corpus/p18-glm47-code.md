```json
{
  "schemaVersion": 1,
  "title": "Add isBlankString helper to core package",
  "why": [
    {
      "text": "Request asks for a helper function that returns true for empty or whitespace-only strings, false otherwise (including non-strings), with unit tests added to the existing core test file and tests run with pnpm.",
      "author": "task request"
    }
  ],
  "claims": [
    {
      "id": "1",
      "text": "isBlankString helper returns true for empty strings",
      "evidence": [
        {
          "kind": "sketch",
          "language": "javascript",
          "code": "export function isBlankString(value) {\n  return typeof value === 'string' && value.trim() === '';\n}",
          "note": "Function implementation using trim() to detect whitespace"
        }
      ],
      "children": [
        {
          "id": "1.1",
          "text": "Function exported from src/index.js",
          "evidence": [
            {
              "kind": "code",
              "path": "repo/e2e-monorepo/packages/core/src/index.js",
              "startLine": 1,
              "endLine": 6,
              "anchor": "export function add(a, b) {",
              "note": "Existing exports pattern to follow"
            }
          ]
        }
      ]
    },
    {
      "id": "2",
      "text": "isBlankString returns true for whitespace-only strings",
      "evidence": [
        {
          "kind": "sketch",
          "language": "javascript",
          "code": "expect(isBlankString('   ')).toBe(true);\nexpect(isBlankString('\\t\\n')).toBe(true);",
          "note": "Test cases for whitespace strings"
        }
      ]
    },
    {
      "id": "3",
      "text": "isBlankString returns false for non-empty strings",
      "evidence": [
        {
          "kind": "sketch",
          "language": "javascript",
          "code": "expect(isBlankString('hello')).toBe(false);\nexpect(isBlankString(' a ')).toBe(false);",
          "note": "Test cases for non-empty strings"
        }
      ]
    },
    {
      "id": "4",
      "text": "isBlankString returns false for non-strings",
      "evidence": [
        {
          "kind": "sketch",
          "language": "javascript",
          "code": "expect(isBlankString(null)).toBe(false);\nexpect(isBlankString(123)).toBe(false);\nexpect(isBlankString(undefined)).toBe(false);",
          "note": "Test cases for non-string types"
        }
      ]
    },
    {
      "id": "5",
      "text": "All core package tests pass with pnpm",
      "evidence": [
        {
          "kind": "code",
          "path": "repo/e2e-monorepo/packages/core/package.json",
          "startLine": 1,
          "endLine": 7,
          "anchor": "  \"scripts\": { \"test\": \"vitest run\" }",
          "note": "Package test script runs vitest"
        }
      ],
      "children": [
        {
          "id": "5.1",
          "text": "Tests added to existing core.test.js",
          "evidence": [
            {
              "kind": "code",
              "path": "repo/e2e-monorepo/packages/core/test/core.test.js",
              "startLine": 1,
              "endLine": 10,
              "anchor": "describe(\"core\", () => {",
              "note": "Existing test structure to add to"
            }
          ]
        }
      ]
    }
  ],
  "notChanging": [
    "Existing exports add() and greet() remain unchanged",
    "Test framework (vitest) stays the same",
    "Package configuration and build scripts unchanged",
    "Other packages in the monorepo are unaffected"
  ],
  "filesChanged": [
    "repo/e2e-monorepo/packages/core/src/index.js",
    "repo/e2e-monorepo/packages/core/test/core.test.js"
  ],
  "risks": [
    "None"
  ],
  "decisions": [],
  "checks": {
    "checks": [
      {
        "label": "isBlankString function exists in index.js",
        "cwd": "repo/e2e-monorepo/packages/core/src",
        "executable": "grep",
        "args": [
          "-q",
          "export function isBlankString",
          "index.js"
        ],
        "proves": [
          "1.1"
        ],
        "expectOnBase": "fail"
      },
      {
        "label": "Unit tests pass for core package",
        "cwd": "repo/e2e-monorepo/packages/core",
        "executable": "pnpm",
        "args": [
          "test"
        ],
        "timeoutSeconds": 60,
        "proves": [
          "1",
          "2",
          "3",
          "4",
          "5"
        ],
        "expectOnBase": "pass"
      }
    ],
    "none_reason": null
  }
}
```