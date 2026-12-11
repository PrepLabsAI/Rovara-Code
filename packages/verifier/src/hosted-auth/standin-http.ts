import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

// Package-free (node built-ins only): shared by the Auth0 and Clerk stand-in handlers, which run in the stand-in container.

/** One line of a stand-in's ledger: the method, the path and the status only. Never a body, a header, a query or a token. */
export type StandInLedgerLine = Readonly<{ method: string; path: string; status: number; at: string }>;
export type StandInHandler = (request: IncomingMessage, response: ServerResponse) => Promise<void>;
export type StandInAnswer = Readonly<{ status: number; body: unknown; headers?: Readonly<Record<string, string>>; html?: string }>;

export const MAX_BODY_BYTES = 64 * 1024;
export const STAND_IN_NOT_SERVED_MESSAGE = "not served by the Rovara stand-in";
export const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, content-type, auth0-client, x-client-info",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-max-age": "600",
} as const;

export class BodyTooLarge extends Error {}

export async function readBody(request: IncomingMessage): Promise<string> {
  let size = 0; const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const piece = chunk as Buffer; size += piece.length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLarge("request body is too large");
    chunks.push(piece);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The fields of a form post or a JSON object body, as plain strings (a value that is not a string is dropped). */
export async function readFields(request: IncomingMessage): Promise<Record<string, string>> {
  const raw = await readBody(request);
  const type = String(request.headers["content-type"] ?? "").toLowerCase();
  if (type.includes("application/json")) {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

const digest = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();
/** Constant-time text comparison (both sides hashed first, so the lengths do not show). */
export const sameText = (left: string, right: string): boolean => timingSafeEqual(digest(left), digest(right));

export const bearerOf = (request: IncomingMessage): string => {
  const header = request.headers.authorization;
  return typeof header === "string" && /^Bearer /i.test(header) ? header.replace(/^Bearer /i, "") : "";
};

/** Sends an answer and writes one ledger line. A JSON body, an HTML page, or nothing (204). */
export function sendAnswer(request: IncomingMessage, response: ServerResponse, url: URL, answer: StandInAnswer, input: { now: () => number; record?: (line: StandInLedgerLine) => void }): void {
  input.record?.({ method: String(request.method ?? "GET").slice(0, 16), path: url.pathname.slice(0, 200), status: answer.status, at: new Date(input.now()).toISOString() });
  if (answer.html !== undefined) { response.writeHead(answer.status, { ...CORS_HEADERS, ...answer.headers, "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); response.end(answer.html); return; }
  if (answer.body === null) { response.writeHead(answer.status, { ...CORS_HEADERS, ...answer.headers, "cache-control": "no-store" }); response.end(); return; }
  response.writeHead(answer.status, { ...CORS_HEADERS, ...answer.headers, "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(answer.body));
}

export const notServed = (): StandInAnswer => ({ status: 404, body: { error: "not_found", error_description: STAND_IN_NOT_SERVED_MESSAGE, msg: STAND_IN_NOT_SERVED_MESSAGE } });
export const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** A text field of a config section, or throw naming the field (parsers of the container's config). */
export function configText(value: unknown, label: string): string {
  if (typeof value !== "string" || value === "") throw new Error(`stand-in config: ${label} is missing`);
  return value;
}
