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
              "code": "const csvCell = (value) => {\n  let text = value == null ? \"\" : String(value);\n  // ... rest of function unchanged\n};"
            }
          ],
          "children": [
            {
              "id": "1.1.1",
              "text": "Change is in server.mjs line 12",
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
  "risks": [
    "Existing CSV exports may change if any order fields contain null or undefined values",
    "Change could affect behavior for orders with missing customer names or totals"
  ],
  "decisions": [],
  "design": {
    "approach": "The csvCell function will be modified to check if the value is null or undefined before converting to string. When value is null or undefined, it becomes an empty string instead of 'null' or 'undefined'. A test will verify this behavior works correctly.",
    "changes": [
      {
        "area": "server.mjs",
        "change": "Replace `let text = String(value);` with `let text = value == null ? \"\" : String(value);` at line 12",
        "why": "Converts null and undefined to empty strings instead of literal text"
      },
      {
        "area": "test/orders.test.mjs",
        "change": "Add test case for null/undefined values in CSV export",
        "why": "Verifies the fix works and prevents regression"
      }
    ],
    "alternatives": [
      {
        "option": "Use explicit null and undefined checks separately",
        "whyNot": "The loose equality `value == null` checks both in one expression and is idiomatic JavaScript"
      },
      {
        "option": "Handle null/undefined at the order level before csvCell",
        "whyNot": "Would require changes in multiple places; csvCell is the right boundary for CSV formatting concerns"
      }
    ],
    "risks": [
      {
        "risk": "Fixture orders have no null values so no production CSV output changes initially",
        "mitigation": "Test specifically creates orders with null/undefined to verify the fix"
      },
      {
        "risk": "Future code might rely on 'null' string output for missing values",
        "mitigation": "Empty string for missing data is standard CSV practice and matches typical spreadsheet import behavior"
      }
    ],
    "covers": [
      {
        "requirementId": "1",
        "how": "csvCell converts null and undefined to empty strings using value == null check"
      },
      {
        "requirementId": "2",
        "how": "Replaces String(value) with conditional to handle null/undefined before conversion"
      },
      {
        "requirementId": "3",
        "how": "New test creates orders with null/undefined fields and asserts CSV exports empty cells"
      }
    ]
  }
}
```