```agentx-plan
{
  "schemaVersion": 1,
  "title": "CSV export: write empty cells for null/undefined; add proof test",
  "why": [
    { "text": "Orders CSV currently writes the words \"null\"/\"undefined\" for empty fields; write empty cells instead and add a test.", "author": "request" }
  ],
  "claims": [
    {
      "id": "1",
      "text": "Owners see empty CSV cells for null/undefined order fields, not words.",
      "evidence": [
        { "kind": "code", "path": "repo/rovara-orders-web-fixture/server.mjs", "startLine": 11, "endLine": 15, "anchor": "const csvCell = (value) => {", "note": "String(value) causes null/undefined to become \"null\"/\"undefined\"." }
      ],
      "children": [
        {
          "id": "1.1",
          "text": "Formula neutralization and CSV quoting remain unchanged.",
          "evidence": [
            { "kind": "code", "path": "repo/rovara-orders-web-fixture/server.mjs", "startLine": 10, "endLine": 10, "anchor": "// A cell that a spreadsheet would read as a formula is prefixed with a quote; a cell with a separator is quoted.", "note": "Existing behavior to preserve." }
          ]
        },
        {
          "id": "1.2",
          "text": "0, false, and empty string are preserved; only nullish become empty cells."
        },
        {
          "id": "1.3",
          "text": "NaN and Infinity remain textual values, not emptied."
        }
      ]
    },
    {
      "id": "2",
      "text": "A test proves null/undefined fields produce empty CSV cells.",
      "evidence": [
        { "kind": "sketch", "language": "js", "code": "test(\"CSV writes empty cells for null/undefined fields\", async () => {\n  const special = { state: orders.state, orders: [\n    { id: \"a3\", tenantId: \"tenant-a\", customer: null, total: undefined, state: \"ready\", placedOn: \"2026-09-04\" },\n    { id: \"a4\", tenantId: \"tenant-a\", customer: \"Bob\", total: 0, state: undefined, placedOn: \"2026-09-05\" }\n  ] };\n  const app = createOrdersApplication({ seed, orders: special, fetchDependency: inventory });\n  const { headers } = await login(app, \"person-de99ad@example.test\");\n  const res = await app.handle({ method: \"GET\", url: \"/api/orders.csv\", headers });\n  assert.equal(res.status, 200);\n  assert.equal(res.body, \"id,customer,total,state,inventory\\r\\na3,,,ready,unavailable\\r\\na4,Bob,0,,unavailable\\r\\n\");\n});", "note": "Asserts exact CRLF, order and empty cells." }
      ]
    },
    {
      "id": "3",
      "text": "No API paths, auth or filtering behavior changes.",
      "evidence": [
        { "kind": "code", "path": "repo/rovara-orders-web-fixture/README.md", "startLine": 21, "endLine": 21, "anchor": "- `GET /api/orders.csv?from&to` (owners only, others get 403) downloads the tenant's orders as CSV with the columns `id,customer,total,state,inventory`. `from` and `to` are optional `YYYY-MM-DD` dates. Cells that start with `=`, `+`, `-`, `@`, tab or carriage return are prefixed with a quote.", "note": "API unchanged; only cell content formatting changes for nullish." },
        { "kind": "code", "path": "repo/rovara-orders-web-fixture/server.mjs", "startLine": 16, "endLine": 16, "anchor": "const tableCsv = (header, rows) => [header, ...rows].map((row) => row.map(csvCell).join(\",\")).join(\"\\r\\n\") + \"\\r\\n\";", "note": "CSV structure and CRLF stay the same." }
      ]
    }
  ],
  "notChanging": [
    "HTML orders table rendering and content.",
    "Endpoint paths, authentication, and authorization rules.",
    "CSV columns, order, and CRLF line endings.",
    "Date range filtering logic in /api/orders.csv.",
    "Inventory lookup and its fallback to 'unavailable'."
  ],
  "risks": [
    "Accidentally blanking 0 or false if nullish check is wrong.",
    "Mismatch in expected CRLF or exact CSV string in tests.",
    "Edge values like NaN/Infinity remain textual; expectation drift.",
    "Any change to csvCell could affect quoting if not preserved."
  ],
  "decisions": [],
  "design": {
    "approach": "Centralize null/undefined-to-empty behavior in csvCell so all CSV cells honor it while preserving existing quoting and formula neutralization. Add a test that builds orders with null/undefined fields and asserts exact CSV output, including CRLF and inventory fallback. No API or data model changes.",
    "changes": [
      { "area": "server.mjs", "change": "Update csvCell to return an empty string for null/undefined values, keeping existing quoting and formula guards.", "why": "Fix the CSV content formatting at the source of cell rendering." },
      { "area": "test/orders.test.mjs", "change": "Add a test that exports CSV when some fields are null/undefined and asserts empty cells.", "why": "Prevent regressions and prove the behavior." }
    ],
    "alternatives": [
      { "option": "Preprocess row data before tableCsv to map nullish to empty.", "whyNot": "Spreads logic across call sites; csvCell is the single point of truth." }
    ],
    "risks": [
      { "risk": "Blanking legitimate falsy values (0/false).", "mitigation": "Use strict nullish checks (value === null || value === undefined)." },
      { "risk": "Line ending or quoting differences break tests.", "mitigation": "Assert exact CRLF and keep existing tableCsv and quoting logic unchanged." }
    ],
    "covers": [
      { "requirementId": "1", "how": "csvCell nullish handling outputs empty cells." },
      { "requirementId": "1.1", "how": "Leave neutralization and quoting logic intact." },
      { "requirementId": "1.2", "how": "Strict nullish check avoids altering 0/false/empty string." },
      { "requirementId": "1.3", "how": "No change for NaN/Infinity; they remain textual." },
      { "requirementId": "2", "how": "New test asserts exact empty cells in CSV." },
      { "requirementId": "3", "how": "No changes to endpoints or filtering logic." }
    ]
  }
}
```