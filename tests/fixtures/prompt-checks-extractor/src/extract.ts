// The extractor: one model call that must answer with the `record_invoice` tool; returns the tool's arguments.
export const MODEL = "gpt-5-mini";

export const SYSTEM_PROMPT = "You read one invoice and record it. Call record_invoice with the vendor, the invoice number and the total in cents. Never guess: leave out what the invoice does not say.";

export const INVOICE_TOOL = {
  type: "function",
  function: {
    name: "record_invoice",
    description: "Record the facts of one invoice.",
    parameters: {
      type: "object",
      properties: { vendor: { type: "string" }, number: { type: "string" }, total_cents: { type: "integer" } },
      required: ["vendor", "number", "total_cents"],
      additionalProperties: false,
    },
  },
} as const;

export function buildRequest(invoiceText: string): Record<string, unknown> {
  return { model: MODEL, temperature: 0, messages: [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content: invoiceText }], tools: [INVOICE_TOOL], tool_choice: { type: "function", function: { name: "record_invoice" } } };
}

export async function extract(invoiceText: string, baseUrl: string, apiKey: string): Promise<string> {
  const response = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` }, body: JSON.stringify(buildRequest(invoiceText)) });
  if (!response.ok) throw new Error(`model call failed: ${response.status}`);
  const body = (await response.json()) as { choices?: Array<{ message?: { tool_calls?: Array<{ function?: { arguments?: string } }> } }> };
  return body.choices?.[0]?.message?.tool_calls?.[0]?.function?.arguments ?? "";
}
