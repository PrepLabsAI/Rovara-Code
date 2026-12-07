```agentx-plan
{
  "schemaVersion": 1,
  "title": "Fix null/undefined handling in csvCell function",
  "why": [
    {
      "text": "Fix an edge case where null or undefined values in order fields are exported as literal 'null' or 'undefined' strings in CSV, when they should be empty strings",
      "author": "task"
    }
  ],
  "claims": [
    {
      "id": "1",
      "text": "CSV export converts null and undefined values to empty strings",
      "evidence": [
        {
          "kind": "code",
          "path": "repo/rovara-orders-web-fixture/server.mjs",
          "startLine": 11,
          "endLine": 14,
          "anchor": "const csvCell = (value) => {"
        }
      ],
      "children": [
        {
          "id": "1.1",
          "text": "csvCell checks for null/undefined before converting to string",
          "evidence": [
            {
              "kind": "sketch",
              "language": "javascript",
              "code": "const csvCell = (value) => {\n  let text = value == null ? \"\" : String(value);\n  if (/^[=+\\-@\\t\\r]/.test(text)) text = `\'${text}`;\n  return /[\",\\r\\n]/.test(text) ? `\"${text.replaceAll('\"', '\"\"')}\"` : text;\n};"
            }
          ],
          "children": [
            {
              "id": "1.1.1",
              "text": "Change is in server.mjs line 12, in csvCell function",
              "evidence": [
                {
                  "kind": "code",
                  "path": "repo/rovara-orders-web-fixture/server.mjs",
                  "startLine": 11,
                  "endLine": 14,
                  "anchor": "const csvCell = (value) => {"
                }
              ]
            }
          ]
        }
      ]
    },
    {
      "id": "2",
      "text": "csvCell function currently uses String(value) which creates 'null' or 'undefined' strings",
      "evidence": [
        {
          "kind": "code",
          "path": "repo/rovara-orders-web-fixture/server.mjs",
          "startLine": 11,
          "endLine": 14,
          "anchor": "let text = String(value);"
        }
      ],
      "children": [
        {
          "id": "2.1",
          "text": "String(null) returns 'null', String(undefined) returns 'undefined'",
          "evidence": [
            {
              "kind": "code",
              "path": "repo/rovara-orders-web-fixture/server.mjs",
              "startLine": 11,
              "endLine": 14,
              "anchor": "let text = String(value);"
            }
          ],
          "children": [
            {
              "id": "2.1.1",
              "text": "Line 12 in server.mjs uses String(value) without null check",
              "evidence": [
                {
                  "kind": "code",
                  "path": "repo/rovara-orders-web-fixture/server.mjs",
                  "startLine": 11,
                  "endLine": 14,
                  "anchor": "let text = String(value);"
                }
              ]
            }
          ]
        }
      ]
    },
    {
      "id": "3",
      "text": "Test validates null and undefined order fields export as empty CSV cells",
      "evidence": [
        {
          "kind": "sketch",
          "language": "javascript",
          "code": "test(\"csvCell converts null/undefined to empty strings\", async () => {\n  const hostile = { state: orders.state, orders: [\n    { id: \"a1\", tenantId: \"tenant-a\", customer: null, total: undefined, state: \"ready\", placedOn: \"2026-09-01\" },\n  ] };\n  const app = createOrdersApplication({ seed, orders: hostile, fetchDependency: inventory });\n  const { headers } = await login(app, \"person-de99ad@example.test\");\n  const response = await app.handle({ method: \"GET\", url: \"/api/orders.csv\", headers });\n  assert.equal(response.body, \"id,customer,total,state,inventory\\r\\na1,,,ready,unavailable\\r\\n\");\n});"
        }
      ],
      "children": [
        {
          "id": "3.1",
          "text": "Test is added to test/orders.test.mjs",
          "evidence": [
            {
              "kind": "code",
              "path": "repo/rovara-orders-web-fixture/test/orders.test.mjs",
              "startLine": 1,
              "endLine": 10,
              "anchor": "import assert from \"node:assert/strict\";"
            }
          ],
          "children": [
            {
              "id": "3.1.1",
              "text": "New test added after existing tests in test/orders.test.mjs",
              "evidence": [
                {
                  "kind": "code",
                  "path": "repo/rovara-orders-web-fixture/test/orders.test.mjs",
                  "startLine": 1,
                  "endLine": 10,
                  "anchor": "import assert from \"node:assert/strict\";"
                }
              ]
            }
          ]
        }
      ]
    }
  ],
  "notChanging": [
    "csvCell formula prefixing logic (cells starting with =, +, -, @)",
    "csvCell separator quoting logic (cells containing comma, quote, or newline)",
    "Other CSV handling functions: tableCsv, csvResponse",
    "validDay date validation function",
    "escapeHtml function"
  ],
  "filesChanged": [
    "repo/rovara-orders-web-fixture/server.mjs",
    "repo/rovara-orders-web-fixture/test/orders.test.mjs"
  ],
  "risks": [
    "Existing CSV exports may change if any order fields contain null or undefined values",
    "Change could affect behavior for orders with missing customer names or totals"
  ],
  "decisions": [],
  "checks": {
    "checks": [
      {
        "label": "csvCell has null/undefined check",
        "cwd": "repo/rovara-orders-web-fixture",
        "executable": "grep",
        "args": [
          "-q",
          "value == null",
          "server.mjs"
        ],
        "proves": [
          "1.1",
          "1.1.1"
        ],
        "expectOnBase": "fail"
      },
      {
        "label": "Unit tests pass including new test",
        "cwd": "repo/rovara-orders-web-fixture",
        "executable": "node",
        "args": [
          "--test"
        ],
        "timeoutSeconds": 60,
        "proves": [
          "1",
          "2",
          "3",
          "3.1",
          "3.1.1",
          "nc1",
          "nc2",
          "nc3",
          "nc4",
          "nc5"
        ],
        "expectOnBase": "pass"
      },
      {
        "label": "Only expected files changed",
        "cwd": "repo/rovara-orders-web-fixture",
        "executable": "git",
        "args": [
          "diff",
          "--quiet",
          "$ROVARA_BASE_SHA",
          "HEAD",
          "--",
          ".",
          ":(exclude)server.mjs",
          ":(exclude)test/orders.test.mjs"
        ],
        "proves": [],
        "expectOnBase": "pass"
      }
    ],
    "none_reason": null
  }
}
```