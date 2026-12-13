// SIGNEDIN-SIGNUP: the fake inbox of a sign-up that confirms by email. A catch-all SMTP server and a tiny read API, both on the sandbox's own loopback (the container that runs this joins the task sandbox's network namespace, as the
// step containers and the stand-in do). The app is pointed at the SMTP port by its own mail settings; the signed-in step reads the mail over the read API, which answers the two requests of a mail catcher's search and message calls (the
// `mailpit` mail source of `signed-in-signup.ts` reads it as it reads one).
//
// What it never does: relay a mail (nothing leaves: a mail is kept in memory and dropped when the server closes), authenticate (any login is accepted, because the app may be set up with one), or keep more than a small, bounded amount.
// It speaks plain SMTP only: no STARTTLS (an app that insists on TLS to its mail server cannot be served, and its sign-up ends "couldn't check").
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createTcpServer, type Server as TcpServer, type Socket } from "node:net";

export const INBOX_HOST = "127.0.0.1";
/** Where the executor image keeps the inbox program (the image copies `packages/verifier/dist`, as for the step program). */
export const SIGNED_IN_INBOX_ENTRY = "/opt/agentx/packages/verifier/dist/executor/signed-in-inbox-entry.js";
const MAIL_MAX = 100;
const MAIL_BYTES_MAX = 256 * 1024;
const LINE_MAX = 4_096;
const CONNECTIONS_MAX = 32;
const IDLE_MS = 15_000;

export type InboxMail = Readonly<{ id: string; to: readonly string[]; raw: string }>;
export type RunningInbox = Readonly<{ smtpPort: number; httpPort: number; mails(): readonly InboxMail[]; close(): Promise<void> }>;

/** The address in `RCPT TO:<a@b>` (or without the brackets), lower case; undefined when there is none. */
export function addressOf(argument: string): string | undefined {
  const found = /^(?:TO:)\s*<?([^<>\s]{1,254})>?/iu.exec(argument.trim());
  return found?.[1]?.toLowerCase();
}

/** One SMTP conversation, line by line. The caller feeds it what the client sent and writes what it returns. */
function session(keep: (mail: { to: string[]; raw: string }) => void): { write(socket: Socket): void } {
  return {
    write(socket) {
      let buffer = "";
      let to: string[] = [];
      let data: string[] | undefined;
      let size = 0;
      let auth: "plain" | "login-user" | "login-pass" | undefined;
      const reply = (text: string): void => { socket.write(`${text}\r\n`); };
      const startAuth = (rest: readonly string[]): void => {
        auth = rest[0]?.toUpperCase() === "LOGIN" ? "login-user" : "plain";
        if (rest[1] !== undefined && auth === "plain") { auth = undefined; reply("235 ok"); } else reply(auth === "login-user" ? "334 VXNlcm5hbWU6" : "334 ");
      };
      const recipient = (rest: readonly string[]): void => {
        const address = addressOf(rest.join(" "));
        if (address === undefined || to.length >= 20) reply("501 bad address"); else { to.push(address); reply("250 ok"); }
      };
      const startData = (): void => { if (to.length === 0) reply("503 need a recipient"); else { data = []; size = 0; reply("354 end with a line holding only a dot"); } };
      const verbs: Readonly<Record<string, (rest: readonly string[]) => void>> = {
        EHLO: () => reply("250-rovara-inbox\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME"),
        HELO: () => reply("250 rovara-inbox"),
        AUTH: startAuth,
        MAIL: () => { to = []; reply("250 ok"); },
        RCPT: recipient,
        DATA: startData,
        RSET: () => { to = []; reply("250 ok"); },
        NOOP: () => reply("250 ok"),
        QUIT: () => { reply("221 bye"); socket.end(); },
      };
      const command = (line: string): void => {
        const [verb = "", ...rest] = line.split(" ");
        const handle = Object.hasOwn(verbs, verb.toUpperCase()) ? verbs[verb.toUpperCase()] : undefined;
        if (handle === undefined) reply("502 not supported"); else handle(rest);
      };
      const line = (text: string): void => {
        if (auth !== undefined) { if (auth === "login-user") { auth = "login-pass"; reply("334 UGFzc3dvcmQ6"); } else { auth = undefined; reply("235 ok"); } return; }
        if (data === undefined) { command(text); return; }
        if (text === ".") { keep({ to, raw: data.join("\r\n") }); data = undefined; to = []; reply("250 queued"); return; }
        size += text.length + 2;
        if (size > MAIL_BYTES_MAX) { data = undefined; to = []; reply("552 too large"); return; }
        data.push(text.startsWith("..") ? text.slice(1) : text);
      };
      socket.setEncoding("utf8");
      socket.setTimeout(IDLE_MS, () => socket.destroy());
      socket.on("error", () => socket.destroy());
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) { const text = buffer.slice(0, end); buffer = buffer.slice(end + 2); line(text); }
        // A line with no end that is already longer than any line may be: the client is not speaking SMTP.
        if (buffer.length > LINE_MAX && data === undefined) socket.destroy();
        else if (buffer.length > MAIL_BYTES_MAX) socket.destroy();
      });
      reply("220 rovara-inbox ready");
    },
  };
}

const listen = (server: TcpServer | HttpServer, port: number, host: string): Promise<void> => new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, host, () => { server.off("error", reject); resolve(); }); });
const close = (server: TcpServer | HttpServer): Promise<void> => new Promise((resolve) => { server.close(() => resolve()); (server as HttpServer).closeAllConnections?.(); });

/** Starts the inbox: SMTP on `smtpPort`, the read API on `httpPort`, both on `host` (the sandbox's loopback). A port in use rejects. */
export async function startInbox(input: { smtpPort: number; httpPort: number; host?: string }): Promise<RunningInbox> {
  const host = input.host ?? INBOX_HOST;
  const held: InboxMail[] = [];
  let counter = 0;
  const keep = (mail: { to: string[]; raw: string }): void => {
    counter += 1;
    held.push({ id: `m${String(counter)}`, to: mail.to, raw: mail.raw });
    if (held.length > MAIL_MAX) held.shift();
  };
  const sockets = new Set<Socket>();
  const smtp = createTcpServer((socket) => {
    if (sockets.size >= CONNECTIONS_MAX) { socket.destroy(); return; }
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    session(keep).write(socket);
  });
  const http = createHttpServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://inbox");
    const send = (status: number, body: unknown): void => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
    if (request.method !== "GET") { send(405, {}); return; }
    if (url.pathname === "/health") { send(200, { ok: true }); return; }
    if (url.pathname === "/api/v1/search") {
      const wanted = /^to:(.{1,254})$/iu.exec(url.searchParams.get("query") ?? "")?.[1]?.toLowerCase();
      send(200, { messages: wanted === undefined ? [] : [...held].reverse().filter((mail) => mail.to.includes(wanted)).map((mail) => ({ ID: mail.id })) });
      return;
    }
    const one = /^\/api\/v1\/message\/([A-Za-z0-9_-]{1,64})$/u.exec(url.pathname)?.[1];
    const found = one === undefined ? undefined : held.find((mail) => mail.id === one);
    if (found === undefined) send(404, {}); else send(200, { ID: found.id, Text: found.raw, HTML: "" });
  });
  await listen(smtp, input.smtpPort, host);
  try { await listen(http, input.httpPort, host); } catch (error) { await close(smtp); throw error; }
  const address = (server: TcpServer | HttpServer): number => (server.address() as { port: number }).port;
  return Object.freeze({
    smtpPort: address(smtp), httpPort: address(http), mails: () => [...held],
    async close() { for (const socket of sockets) socket.destroy(); await Promise.all([close(smtp), close(http)]); },
  });
}
