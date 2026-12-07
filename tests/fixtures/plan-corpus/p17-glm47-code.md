```agentx-plan
{
  "schemaVersion": 1,
  "title": "Add truncateText helper to core package",
  "why": [
    {
      "text": "Request asks to add a helper that truncates text to max characters, appending ellipsis when exceeded.",
      "author": "request"
    }
  ],
  "claims": [
    {
      "id": "1",
      "text": "truncateText returns text unchanged when at most max characters",
      "evidence": [
        {
          "kind": "sketch",
          "language": "javascript",
          "code": "export function truncateText(text, max) {\n  if (text.length <= max) return text;\n  return text.slice(0, max - 1) + '…';\n}",
          "note": "Implementation returns text when length <= max"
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
              "endLine": 3,
              "anchor": "export function add(a, b) {"
            }
          ]
        },
        {
          "id": "1.2",
          "text": "Uses Unicode ellipsis U+2026",
          "evidence": [
            {
              "kind": "sketch",
              "language": "javascript",
              "code": "return text.slice(0, max - 1) + '…';",
              "note": "Ellipsis character is standard '…'"
            }
          ]
        }
      ]
    },
    {
      "id": "2",
      "text": "truncateText truncates and adds ellipsis when text exceeds max",
      "evidence": [
        {
          "kind": "sketch",
          "language": "javascript",
          "code": "if (text.length <= max) return text;\nreturn text.slice(0, max - 1) + '…';",
          "note": "Returns first max-1 chars followed by ellipsis"
        }
      ],
      "children": [
        {
          "id": "2.1",
          "text": "Result length is exactly max characters",
          "evidence": [
            {
              "kind": "sketch",
              "language": "javascript",
              "code": "// text.length = max+1 => result is (max-1) + '...' = max\n// text.length = max+10 => result is (max-1) + '...' = max",
              "note": "When truncating, output always has max characters"
            }
          ]
        }
      ]
    },
    {
      "id": "3",
      "text": "Unit tests verify truncateText behavior",
      "evidence": [
        {
          "kind": "sketch",
          "language": "javascript",
          "code": "import { describe, expect, it } from \"vitest\";\nimport { truncateText } from \"../src/index.js\";\n\ndescribe(\"truncateText\", () => {\n  it(\"returns text unchanged when at most max\", () => {\n    expect(truncateText(\"hello\", 10)).toBe(\"hello\");\n  });\n  it(\"truncates and adds ellipsis when max exceeded\", () => {\n    expect(truncateText(\"hello world\", 8)).toBe(\"hello w…\");\n  });\n  it(\"handles exact max length unchanged\", () => {\n    expect(truncateText(\"hello\", 5)).toBe(\"hello\");\n  });\n  it(\"handles empty string\", () => {\n    expect(truncateText(\"\", 10)).toBe(\"\");\n  });\n});",
          "note": "Tests cover normal cases and edge cases"
        }
      ],
      "children": [
        {
          "id": "3.1",
          "text": "Tests added to test/core.test.js",
          "evidence": [
            {
              "kind": "code",
              "path": "repo/e2e-monorepo/packages/core/test/core.test.js",
              "startLine": 1,
              "endLine": 4,
              "anchor": "import { describe, expect, it } from \"vitest\";"
            }
          ]
        },
        {
          "id": "3.2",
          "text": "Tests import truncateText from src/index.js",
          "evidence": [
            {
              "kind": "code",
              "path": "repo/e2e-monorepo/packages/core/test/core.test.js",
              "startLine": 2,
              "endLine": 2,
              "anchor": "import { add, greet, clampNumber } from \"../src/index.js\";"
            }
          ]
        }
      ]
    },
    {
      "id": "4",
      "text": "Core package tests pass after changes",
      "children": [
        {
          "id": "4.1",
          "text": "Test runner is vitest",
          "evidence": [
            {
              "kind": "code",
              "path": "repo/e2e-monorepo/packages/core/package.json",
              "startLine": 7,
              "endLine": 7,
              "anchor": "  \"scripts\": { \"test\": \"vitest run\" }"
            }
          ]
        },
        {
          "id": "4.2",
          "text": "Run from packages/core directory",
          "evidence": [
            {
              "kind": "code",
              "path": "repo/e2e-monorepo/packages/core/package.json",
              "startLine": 7,
              "endLine": 7,
              "anchor": "  \"scripts\": { \"test\": \"vitest run\" }"
            }
          ]
        }
      ]
    }
  ],
  "notChanging": [
    "Existing exported functions (add, greet, clampNumber) remain unchanged",
    "Existing test cases for add, greet, clampNumber remain unchanged",
    "Package configuration and test script remain unchanged"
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
        "label": "Existing add export unchanged",
        "kind": "file-contains",
        "cwd": "repo/e2e-monorepo/packages/core",
        "path": "src/index.js",
        "text": "export function add(a, b) {",
        "proves": [
          "nc1"
        ],
        "expectOnBase": "pass"
      },
      {
        "label": "Existing greet export unchanged",
        "kind": "file-contains",
        "cwd": "repo/e2e-monorepo/packages/core",
        "path": "src/index.js",
        "text": "export function greet(name) {",
        "proves": [
          "nc1"
        ],
        "expectOnBase": "pass"
      },
      {
        "label": "Existing clampNumber export unchanged",
        "kind": "file-contains",
        "cwd": "repo/e2e-monorepo/packages/core",
        "path": "src/index.js",
        "text": "export function clampNumber(value, min, max) {",
        "proves": [
          "nc1"
        ],
        "expectOnBase": "pass"
      },
      {
        "label": "Existing add test unchanged",
        "kind": "file-contains",
        "cwd": "repo/e2e-monorepo/packages/core",
        "path": "test/core.test.js",
        "text": "expect(add(2, 3)).toBe(5);",
        "proves": [
          "nc2"
        ],
        "expectOnBase": "pass"
      },
      {
        "label": "Existing greet test unchanged",
        "kind": "file-contains",
        "cwd": "repo/e2e-monorepo/packages/core",
        "path": "test/core.test.js",
        "text": "expect(greet(\"Rovara\")).toBe(\"Hello, Rovara!\");",
        "proves": [
          "nc2"
        ],
        "expectOnBase": "pass"
      },
      {
        "label": "Existing clampNumber tests unchanged",
        "kind": "file-contains",
        "cwd": "repo/e2e-monorepo/packages/core",
        "path": "test/core.test.js",
        "text": "expect(clampNumber(7, 10, 5)).toBe(7);",
        "proves": [
          "nc2"
        ],
        "expectOnBase": "pass"
      },
      {
        "label": "Core package tests pass",
        "cwd": "repo/e2e-monorepo/packages/core",
        "executable": "npm",
        "args": [
          "test"
        ],
        "timeoutSeconds": 60,
        "proves": [
          "1",
          "2",
          "3",
          "4"
        ],
        "expectOnBase": "pass"
      },
      {
        "label": "truncateText exported from src/index.js",
        "kind": "file-contains",
        "cwd": "repo/e2e-monorepo/packages/core",
        "path": "src/index.js",
        "text": "export function truncateText(text, max) {",
        "proves": [
          "1.1",
          "1",
          "2"
        ],
        "expectOnBase": "fail"
      },
      {
        "label": "truncateText import in test file",
        "kind": "file-contains",
        "cwd": "repo/e2e-monorepo/packages/core",
        "path": "test/core.test.js",
        "text": "import { truncateText } from \"../src/index.js\";",
        "proves": [
          "3.1",
          "3.2",
          "3"
        ],
        "expectOnBase": "fail"
      },
      {
        "label": "Package config unchanged",
        "kind": "file-contains",
        "cwd": "repo/e2e-monorepo/packages/core",
        "path": "package.json",
        "text": "\"scripts\": { \"test\": \"vitest run\" }",
        "proves": [
          "nc3"
        ],
        "expectOnBase": "pass"
      }
    ],
    "none_reason": null
  }
}
```