// A fake OpenAI chat completions endpoint for offline demos: it obeys the tool schema it is given, so a schema change shows in its answers.
import { createServer } from "node:http";

export function startFakeOpenAI(port = 0) {
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const properties = body.tools?.[0]?.function?.parameters?.properties ?? {};
      const text = body.messages.at(-1).content;
      const known = { vendor: /from (\w[\w ]*?)[,.]/i.exec(text)?.[1] ?? "Unknown", number: /no\.? ?(\w+)/i.exec(text)?.[1] ?? "0", total_cents: Math.round(Number(/\$([\d.]+)/.exec(text)?.[1] ?? "0") * 100), currency: /EUR/.test(text) ? "EUR" : "USD" };
      const args = Object.fromEntries(Object.keys(properties).map((key) => [key, known[key]]));
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ choices: [{ message: { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "record_invoice", arguments: JSON.stringify(args) } }] } }] }));
    });
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/v1` })));
}
