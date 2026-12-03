// Port lane L4b: the egress gateway of one local worker. Lane L4-NETG: the same program also runs on each EC2 worker host ("host" mode, below), started by packages/worker/ec2/sandbox-egress.sh.
// This is the program that runs inside the helper container (`node -e`), kept as text so the broker needs no build step for it and
// tests can run the very same text. It uses only Node built-ins. Edit it here; there is no other copy.
import { EGRESS_RESOLVER_ADDRESSES, EGRESS_PORT_WORDS, EGRESS_REFUSAL_WORDS, EGRESS_REFUSED_PORTS, EGRESS_OPEN_BLOCK, EGRESS_OPEN_MAX_MS, EGRESS_POLICY_BLOCKED_MAX, EGRESS_POLICY_FILE_MAX_BYTES, EGRESS_POLICY_HOSTS_MAX, METADATA_ADDRESS_BLOCK, METADATA_NAME_BLOCK, RESTRICTED_BLOCKS_AI_PROVIDERS } from "./egress-policy.js";

// NETWORK-B slice 2: the constants below are written into the program text from egress-policy.ts, so the program and the typed reference (`egressJudge`) can never disagree about the block list, the open ceiling or the resolvers.
// A test runs both over one corpus. Nothing in the program text may use a backtick or a dollar-brace of its own.
export const EGRESS_GATEWAY_SOURCE = String.raw`"use strict";
// Rovara local egress gateway (lane L4b). One per worker. Runs in a container on three Docker networks:
//   worker network   (internal): the worker. Name server, web forwarder, callback relay.
//   sandbox network  (internal): the task sandboxes. Name server and web forwarder only.
//   external network (bridge):   the way out to the internet, and the published port the broker reaches the worker through.
// Neither internal network has a route, a gateway address or a host address, so a container on it can reach only what is
// on the same network. This process is the one way out: it answers names only for the allow-listed domains (everything
// else is NXDOMAIN, as the DNS firewall does on EC2), forwards port 443 by the name in the TLS hello and port 80 by the
// Host header, and connects only to public addresses it resolved and checked itself.
//
// HOST MODE (config.mode === "host", an EC2 worker, lane L4-NETG): the gateway has TWO networks only, the sandbox network (internal) and the external network (bridge); there is no worker network (the worker runs on
// the host's own network), no callback relay and no published port. There is no static allow list either: a name is allowed when (1) it is a plain public-style name, (2) it is NOT on the sandbox deny list (the push-capable
// registries, config.sandboxDenied) and (3) the host's own resolver (the VPC resolver, behind the DNS firewall) answers it with public addresses. So a name the DNS firewall blocks is NXDOMAIN to the sandbox too, and the registries
// the host itself pulls from stay refused to the sandbox. Anything not said exactly "host" is the laptop mode, so a mistyped mode never opens the list.
//
// PER-INVOCATION POLICY (host mode, NETWORK-B slice 2, config.policyFile): the worker writes ONE small file before any agent command of an invocation runs and takes it back when it ends; this program reads it on EVERY decision (no cache window) and
// reads anything it cannot trust (missing, a link, too big, not JSON, wrong shape, an open policy past its notAfter) as "restricted, no project hosts". For a SANDBOX: phase "open" (Get ready) allows every plain public name except the open block list
// (cloud metadata, AI providers) and is looked up by this program's own resolver path (the open-phase resolver: a Route 53 Resolver inbound endpoint outside the VPC DNS firewall); phase "restricted" is the rules above PLUS the project's own hosts (exact, or "*.base" for subdomains only), also looked up by the upstream, because the
// VPC resolver would refuse them. A tunnel opened under "open" or for a project host is cut within half a second of the policy no longer allowing it. The worker role and the daemon proxy are not touched by the policy.
//
// DAEMON PROXY (config.proxy, host mode only, lane L4-NETG3): the Docker daemon's OWN fetches while it builds an image ('ADD <url>', the base image of a 'FROM', a dev container feature) run on the host, outside the walled build containers. On
// a gateway-mode worker the daemon is given this proxy (HTTP_PROXY / HTTPS_PROXY in its systemd unit). It listens on the EXTERNAL address only and answers only the host's own address on that network (config.proxy.peer), so no sandbox or build
// container can use it. It takes CONNECT host:443 and absolute-URI GET/HEAD for http://host[:80]/, nothing else, and judges the NAME exactly as the forwarders do (a plain name, never an address; the host resolver must answer it with public
// addresses; the connection goes to those addresses only), except that the sandbox deny list does not apply (the daemon pulls images from the registries the sandboxes are denied) and S3 hosts are refused, because any bucket is a place to
// send data (the one S3 host a registry pull needs is ECR's layer bucket).
const net = require("net");
const dgram = require("dgram");
const http = require("http");
const dns = require("dns");
const os = require("os");

const config = JSON.parse(process.env.ROVARA_GW_CONFIG || "{}");
const LIMITS = Object.assign({ maxConnections: 1024, idleMs: 600000, connectMs: 15000, helloMs: 10000, maxBodyBytes: 16777216, refusedMax: 64, refusedIdleMs: 5000, refusedPeekMs: 250, lookupsMax: 256 }, config.limits || {});
const ALLOWED = (config.allowed || []).map(function (entry) { return String(entry).toLowerCase(); });
// Names the SANDBOX network may not reach even when they are on the list (the model hosts: a product's model call goes through the model bridge with the user's own key, never straight out). The worker's network ignores it.
const SANDBOX_DENIED = (config.sandboxDenied || []).map(function (entry) { return String(entry).toLowerCase(); });
// EC2 host mode (see the header): the allow decision is the host resolver's answer, and the deny list is the only static rule.
const HOST_MODE = config.mode === "host";
// Host mode, lane L4-NETG follow-up: the S3 names are denied to the sandbox side too, but, unlike the registries, a project can lift ONE exact S3 host at a time: by naming that exact host in the policy file below.
const SANDBOX_DENIED_S3 = HOST_MODE ? (config.sandboxDeniedS3 || []).map(function (entry) { return String(entry).toLowerCase(); }) : [];
// NETWORK-B slice 2: the per-invocation policy file (see the header). The worker, not a sandbox, writes it into a folder no sandbox mounts.
const POLICY_FILE = HOST_MODE && typeof config.policyFile === "string" ? config.policyFile : "";
const POLICY_MAX_HOSTS = ${EGRESS_POLICY_HOSTS_MAX};
const POLICY_MAX_BYTES = ${EGRESS_POLICY_FILE_MAX_BYTES};
const POLICY_MAX_BLOCKED = ${EGRESS_POLICY_BLOCKED_MAX};
const OPEN_MAX_MS = ${EGRESS_OPEN_MAX_MS};
const DEFAULT_OPEN_BLOCKED = ${JSON.stringify(EGRESS_OPEN_BLOCK)};
const DEFAULT_METADATA_NAMES = ${JSON.stringify(METADATA_NAME_BLOCK)};
const METADATA_ADDRESSES = ${JSON.stringify(METADATA_ADDRESS_BLOCK)};
const DEFAULT_RESOLVERS = ${JSON.stringify(EGRESS_RESOLVER_ADDRESSES.map((address) => ({ address: address, port: 53 })))};
const REFUSAL_WORDS = ${JSON.stringify(EGRESS_REFUSAL_WORDS)};
const PORT_WORDS = ${JSON.stringify(EGRESS_PORT_WORDS)};
const DEFAULT_RESTRICTED_BLOCKS_AI = ${JSON.stringify(RESTRICTED_BLOCKS_AI_PROVIDERS)};
const DEFAULT_REFUSED_PORTS = ${JSON.stringify(EGRESS_REFUSED_PORTS)};
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const stats = { dnsAllowed: 0, dnsRefused: 0, webAllowed: 0, webRefused: 0 };

// ---- logging (round 3, S1). Each class of line has its own budget per minute, so a flood of one cannot hide another: ordinary lines 40, refusals 200, cloud metadata refusals 100 (never suppressed by the rest), allowed destinations 600.
// A budget that ran out says how many lines it dropped (one "log_dropped" line when its minute ends). Names are cleaned (a name is repository-controlled text); a line never carries a path, a URL, a header or a body.
const QUIET = process.env.ROVARA_GW_LIBRARY === "1"; // loaded as a library by the tests: say nothing, unless a test asks for the lines (ROVARA_GW_TEST_LOG=1: they are kept in testLines)
const TEST_LOG = QUIET && process.env.ROVARA_GW_TEST_LOG === "1";
const testLines = [];
// Library mode only: the tests open the 443 and 80 forwarders on a port of their own (0 for any free one). A running gateway always uses 443 and 80.
const TLS_PORT = QUIET && process.env.ROVARA_GW_TLS_PORT !== undefined ? Number(process.env.ROVARA_GW_TLS_PORT) : 443;
const PLAIN_PORT = QUIET && process.env.ROVARA_GW_PLAIN_PORT !== undefined ? Number(process.env.ROVARA_GW_PLAIN_PORT) : 80;
const PROXY = HOST_MODE && config.proxy && typeof config.proxy === "object" && typeof config.proxy.peer === "string" ? config.proxy : undefined;
const PROXY_PORT = QUIET && process.env.ROVARA_GW_PROXY_PORT !== undefined ? Number(process.env.ROVARA_GW_PROXY_PORT) : PROXY ? Number(PROXY.port) : 0;
const TEST_ADDRESSES = QUIET ? process.env.ROVARA_GW_TEST_ADDRESSES : undefined;
const DNS_PORT = QUIET && process.env.ROVARA_GW_DNS_PORT !== undefined ? Number(process.env.ROVARA_GW_DNS_PORT) : 53;
// The open block list and the resolvers are the program's own (written in from egress-policy.ts); only a test, in library mode, may name others.
// Whether the restricted phase refuses the AI providers too (the one setting, RESTRICTED_BLOCKS_AI_PROVIDERS in egress-policy.ts); a library test may name the other state.
const RESTRICTED_BLOCKS_AI = QUIET && typeof config.restrictedBlocksAi === "boolean" ? config.restrictedBlocksAi : DEFAULT_RESTRICTED_BLOCKS_AI;
const METADATA_NAMES = HOST_MODE ? DEFAULT_METADATA_NAMES : [];
const OPEN_BLOCKED = HOST_MODE ? (QUIET && Array.isArray(config.openBlocked) ? config.openBlocked : DEFAULT_OPEN_BLOCKED).map(function (entry) { return String(entry).toLowerCase(); }) : [];
// The other ports that answer with words (see EGRESS_REFUSED_PORTS). A library test names its own (an unprivileged port); with none named a library load binds none.
const REFUSED_PORTS = HOST_MODE ? (QUIET ? (process.env.ROVARA_GW_REFUSED_PORTS === undefined ? [] : JSON.parse(process.env.ROVARA_GW_REFUSED_PORTS)) : DEFAULT_REFUSED_PORTS) : [];
// A library load never asks the real endpoint: with no resolver named by the test it asks none (and falls back to the host's resolver, as a gateway whose endpoint cannot be reached does).
const RESOLVERS = HOST_MODE ? (QUIET ? (Array.isArray(config.resolvers) ? config.resolvers : []) : DEFAULT_RESOLVERS) : [];
// INFRA-BETA-1130: the host's own resolvers (the VPC resolver behind the DNS firewall), by address, from the stage's configuration. The "host" route asks them with this program's own DNS client, as the open phase asks its
// resolvers: getaddrinfo inside this container goes through Docker's embedded resolver, which on beta never forwarded (every base name of a restricted task timed out, and the sandbox saw "temporary failure"). Port 53 always; a library
// test may give an object with its own port. None configured (an older stage): getaddrinfo, as before.
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const HOST_RESOLVERS = HOST_MODE && Array.isArray(config.hostResolvers) ? config.hostResolvers.map(function (entry) {
  if (typeof entry === "string" && IPV4.test(entry) && entry.indexOf("127.") !== 0) return { address: entry, port: 53 };
  if (QUIET && entry && typeof entry === "object" && typeof entry.address === "string" && typeof entry.port === "number") return { address: entry.address, port: entry.port };
  return undefined;
}).filter(function (entry) { return entry !== undefined; }) : [];
const LOG_BUDGETS = { ordinary: 40, refused: 200, metadata: 100, allowed: 600, cap: 5 };
const LOG_WINDOW_MS = 60000;
const logState = {};
function emitLine(line) {
  if (TEST_LOG) testLines.push(line);
  else process.stdout.write(JSON.stringify(line) + "\n");
}
function log(event, fields, budget) {
  if (QUIET && !TEST_LOG) return;
  const name = budget || "ordinary";
  const now = Date.now();
  const state = logState[name] || (logState[name] = { start: now, count: 0, dropped: 0 });
  if (now - state.start > LOG_WINDOW_MS) {
    if (state.dropped > 0) emitLine({ component: "egress-gateway", event: "log_dropped", budget: name, dropped: state.dropped });
    state.start = now;
    state.count = 0;
    state.dropped = 0;
  }
  if (state.count >= LOG_BUDGETS[name]) { state.dropped += 1; return; }
  state.count += 1;
  const line = Object.assign({ component: "egress-gateway", event: event }, fields || {});
  if (typeof line.host === "string") line.host = line.host.replace(/[^a-z0-9.*-]/gi, "?").slice(0, 100);
  emitLine(line);
}
// A budget that ran out in a quiet minute still reports what it dropped (called once a minute by a running gateway).
function flushDropped() {
  const now = Date.now();
  Object.keys(logState).forEach(function (name) {
    const state = logState[name];
    if (now - state.start > LOG_WINDOW_MS && state.dropped > 0) {
      emitLine({ component: "egress-gateway", event: "log_dropped", budget: name, dropped: state.dropped });
      state.start = now;
      state.count = 0;
      state.dropped = 0;
    }
  });
}
// The refusal budget a reason belongs to: cloud metadata has its own.
function refusalBudget(reason) { return reason === "metadata" ? "metadata" : "refused"; }
// Every destination a sandbox is let through to in the open phase (and every project host), once per host, port and phase for ten minutes: host, port, phase, nothing else. A Get ready run's contacted sites can be listed from these lines afterwards.
const ALLOWED_REPEAT_MS = 600000;
const allowedSeen = new Map();
function noteAllowed(host, port, verdict) {
  if (!HOST_MODE || verdict === undefined || (verdict.kind !== "open" && verdict.kind !== "project")) return;
  const phase = verdict.kind === "open" ? "open" : "restricted";
  const key = host + "|" + String(port) + "|" + phase;
  const now = Date.now();
  const last = allowedSeen.get(key);
  if (last !== undefined && now - last < ALLOWED_REPEAT_MS) return;
  if (allowedSeen.size >= 4000) allowedSeen.clear();
  allowedSeen.set(key, now);
  log("allowed", { host: host, port: port, phase: phase, kind: verdict.kind }, "allowed");
}

// ---- names and the allow-list
function validName(host) {
  if (typeof host !== "string" || host.length === 0 || host.length > 253) return false;
  const labels = host.split(".");
  if (labels.length < 2) return false;
  for (let i = 0; i < labels.length; i++) if (!LABEL.test(labels[i])) return false;
  // A real top-level name has a letter, so 127.1, 0x7f.1 and 2130706433 are never names.
  return /[a-z]/.test(labels[labels.length - 1]);
}
// A deny entry is an exact name, "*.suffix" (any name under it, never the bare suffix), or a pattern with "*" labels: a leading "*" is one or more labels and an inner "*" is exactly one label ("*.dkr.ecr.*.amazonaws.com").
function labelMatches(pattern, label) {
  // A label that ends in "*" and has a prefix ("s3-*") is any one label with that prefix.
  if (pattern.length > 1 && pattern.charAt(pattern.length - 1) === "*") return label.length >= pattern.length && label.slice(0, pattern.length - 1) === pattern.slice(0, pattern.length - 1);
  return pattern === label;
}
function patternCovers(entry, host) {
  const e = entry.split(".");
  const h = host.split(".");
  let ei = e.length - 1;
  let hi = h.length - 1;
  while (ei >= 0) {
    if (e[ei] === "*") {
      if (ei === 0) return hi >= 0;
      if (hi < 0) return false;
    } else if (hi < 0 || !labelMatches(e[ei], h[hi])) return false;
    ei -= 1;
    hi -= 1;
  }
  return hi < 0;
}
function listCovers(list, host) {
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (entry.indexOf("*") !== -1) {
      if (patternCovers(entry, host)) return true;
    } else if (host === entry) return true;
  }
  return false;
}
// ---- the per-invocation policy (host mode, NETWORK-B slice 2): read on every decision, closed on any doubt
function policyOf(phase, hosts, blocked) {
  return { phase: phase, hosts: hosts, blocked: new Set(blocked || []), exact: new Set(hosts.filter(function (entry) { return entry.indexOf("*") === -1; })), wild: hosts.filter(function (entry) { return entry.indexOf("*.") === 0; }) };
}
const RESTRICTED = policyOf("restricted", []);
// A host of the policy: exact, lower-case, a plain name, or "*." and a plain name (subdomains only). No other "*", no address, no odd character.
function policyHost(entry) {
  if (typeof entry !== "string" || entry !== entry.toLowerCase()) return false;
  const base = entry.indexOf("*.") === 0 ? entry.slice(2) : entry;
  return base.indexOf("*") === -1 && validName(base);
}
function parsePolicy(text, now) {
  let parsed;
  try { parsed = JSON.parse(text); } catch (error) { return RESTRICTED; }
  if (parsed === null || typeof parsed !== "object" || parsed.version !== 1 || !Array.isArray(parsed.hosts)) return RESTRICTED;
  const hosts = [];
  for (let i = 0; i < parsed.hosts.length && hosts.length < POLICY_MAX_HOSTS; i++) if (policyHost(parsed.hosts[i]) && hosts.indexOf(parsed.hosts[i]) === -1) hosts.push(parsed.hosts[i]);
  // The company's own model gateway hosts the open phase may not reach: plain, lower-case names only.
  const blocked = [];
  if (Array.isArray(parsed.blocked)) for (let i = 0; i < parsed.blocked.length && blocked.length < POLICY_MAX_BLOCKED; i++) if (typeof parsed.blocked[i] === "string" && parsed.blocked[i] === parsed.blocked[i].toLowerCase() && validName(parsed.blocked[i])) blocked.push(parsed.blocked[i]);
  if (parsed.phase !== "open") return policyOf("restricted", hosts, blocked);
  // An open policy is good only until its notAfter, and never further away than the ceiling (a dead worker, a clock fault, a hand-written file cannot hold a machine open).
  const notAfter = parsed.notAfter;
  return typeof notAfter === "number" && isFinite(notAfter) && notAfter > now && notAfter <= now + OPEN_MAX_MS + 60000 ? policyOf("open", hosts, blocked) : policyOf("restricted", hosts, blocked);
}
function currentPolicy() {
  if (POLICY_FILE === "") return RESTRICTED;
  try {
    const fs = require("fs");
    const info = fs.lstatSync(POLICY_FILE);
    if (!info.isFile() || info.size > POLICY_MAX_BYTES) return RESTRICTED;
    return parsePolicy(fs.readFileSync(POLICY_FILE, "utf8"), Date.now());
  } catch (error) {
    return RESTRICTED;
  }
}
const DENIED = { allowed: false };
function denied(reason) { return { allowed: false, reason: reason }; }
// What a SANDBOX may reach by name, before any lookup (the typed reference is egressJudge in egress-policy.ts). "route" says who looks the name up: the host's resolver (the base list) or this program's own upstream.
function judge(host) {
  if (!validName(host)) return denied("not_a_name");
  const policy = currentPolicy();
  // Cloud metadata in EVERY phase; the AI providers (model calls go through Rovara's own AI route) and the company's own AI gateways in the open phase, and in the restricted phase once RESTRICTED_BLOCKS_AI is on.
  if (listCovers(METADATA_NAMES, host)) return denied("metadata");
  // The company's own AI gateways (a project's own address, the company's own endpoint) are refused by name in EVERY phase: the restricted phase lets any other name through to the host's resolver.
  if ((policy.phase === "open" || RESTRICTED_BLOCKS_AI) && listCovers(OPEN_BLOCKED, host)) return denied("ai_provider");
  if (policy.blocked.has(host)) return denied("company_gateway");
  if (policy.phase === "open") return { allowed: true, route: "gate", kind: "open" };
  if (listCovers(SANDBOX_DENIED, host)) return denied("registry");
  const exact = policy.exact.has(host);
  // The S3 names: denied to a sandbox unless the project lifted exactly this host. The hard (registry) deny above is never lifted, and a wildcard never lifts S3.
  if (listCovers(SANDBOX_DENIED_S3, host) && !exact) return denied("s3");
  if (exact || policy.wild.some(function (entry) { return host.length > entry.length - 1 && host.slice(host.length - (entry.length - 1)) === entry.slice(1); })) return { allowed: true, route: "gate", kind: "project" };
  return { allowed: true, route: "host", kind: "base" };
}
function hostAllowed(host, role) {
  if (!validName(host)) return false;
  // Host mode, a sandbox: the policy decides. Fail closed: only a caller that says exactly "worker" is exempt, so a missing or odd role is a sandbox.
  if (HOST_MODE && role !== "worker") return judge(host).allowed;
  if (role !== "worker" && listCovers(SANDBOX_DENIED, host)) return false;
  // Host mode (the worker): no static list; the caller (the name server, the forwarders) asks the host resolver next (resolvePublic), and a name it does not answer with public addresses is refused there.
  if (HOST_MODE) return true;
  for (let i = 0; i < ALLOWED.length; i++) {
    const entry = ALLOWED[i];
    if (entry.charAt(0) === "*" && entry.charAt(1) === ".") {
      const suffix = entry.slice(1);
      if (host.length > suffix.length && host.endsWith(suffix)) return true;
    } else if (host === entry) return true;
  }
  return false;
}
// One judgement per decision (the forwarders use it so the policy cannot change between the check and the lookup): the verdict of judge for a sandbox in host mode, hostAllowed's answer for every other role and mode.
function decide(host, role) {
  if (HOST_MODE && role !== "worker") return judge(host);
  return hostAllowed(host, role) ? { allowed: true, route: "host", kind: "base" } : DENIED;
}
function routeOf(host, role) {
  return decide(host, role).route || "host";
}

// ---- addresses
function ipv4ToInt(ip) {
  const parts = String(ip).split(".");
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (let i = 0; i < 4; i++) {
    if (!/^[0-9]{1,3}$/.test(parts[i]) || Number(parts[i]) > 255) return undefined;
    value = value * 256 + Number(parts[i]);
  }
  return value;
}
function inCidr(ip, cidr) {
  const slash = String(cidr).indexOf("/");
  const base = ipv4ToInt(cidr.slice(0, slash));
  const bits = Number(cidr.slice(slash + 1));
  const value = ipv4ToInt(ip);
  if (base === undefined || value === undefined || !(bits >= 0 && bits <= 32)) return false;
  if (bits === 0) return true;
  const size = Math.pow(2, 32 - bits);
  return Math.floor(base / size) === Math.floor(value / size);
}
const NOT_PUBLIC = ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24",
  "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4"];
function publicAddress(ip) {
  if (ipv4ToInt(ip) === undefined) return false;
  for (let i = 0; i < NOT_PUBLIC.length; i++) if (inCidr(ip, NOT_PUBLIC[i])) return false;
  return true;
}

// Linux delivers a packet addressed to ANY of this container's addresses whichever interface it arrived on, so a process on the sandbox
// network that can route through the gateway (it would need NET_ADMIN, which a sandbox does not have) could talk to a service bound to
// the gateway's worker-network or external address. Every service therefore answers only peers on the network it was opened for.
function peerIn(address, cidr) {
  return typeof address === "string" && inCidr(address.replace(/^::ffff:/, ""), cidr);
}

// Where the interfaces are: a role per network, by the subnet the broker read from Docker.
function localAddresses() {
  // Library mode only: a test names the addresses (the loopback is an "internal" interface and is skipped below).
  if (TEST_ADDRESSES) return JSON.parse(TEST_ADDRESSES);
  const found = { worker: [], sandbox: [], external: [] };
  const interfaces = os.networkInterfaces();
  Object.keys(interfaces).forEach(function (name) {
    (interfaces[name] || []).forEach(function (entry) {
      if (entry.family !== "IPv4" || entry.internal) return;
      Object.keys(found).forEach(function (role) {
        if (config.nets && config.nets[role] && inCidr(entry.address, config.nets[role])) found[role].push(entry.address);
      });
    });
  });
  return found;
}

// ---- name server: an allowed name answers with the gateway's own address on the asking network, everything else is NXDOMAIN
function parseQuestion(message) {
  if (message.length < 17) return undefined;
  const flags = message.readUInt16BE(2);
  if ((flags & 0x8000) !== 0) return undefined; // a response, not a query
  if (message.readUInt16BE(4) !== 1) return undefined;
  const labels = [];
  let offset = 12;
  for (;;) {
    if (offset >= message.length) return undefined;
    const length = message[offset];
    if (length === 0) { offset += 1; break; }
    if (length > 63) return undefined; // a compressed or malformed name
    if (offset + 1 + length > message.length) return undefined;
    labels.push(message.toString("latin1", offset + 1, offset + 1 + length).toLowerCase());
    offset += 1 + length;
  }
  if (offset + 4 > message.length) return undefined;
  return { name: labels.join("."), type: message.readUInt16BE(offset), end: offset + 4, opcode: (flags >> 11) & 0xf, recursion: (flags & 0x0100) !== 0 };
}
function answerFor(message, localIp, role, resolutionFailed) {
  const question = parseQuestion(message);
  if (question === undefined) return undefined;
  const header = Buffer.from(message.subarray(0, 12));
  const echoed = message.subarray(12, question.end);
  let rcode = 0;
  let answers = 0;
  let body = Buffer.alloc(0);
  if (question.opcode !== 0) rcode = 4;
  else if (resolutionFailed === true || !hostAllowed(question.name, role)) { rcode = 3; stats.dnsRefused += 1; }
  else {
    stats.dnsAllowed += 1;
    if (question.type === 1) {
      const octets = String(localIp).split(".").map(Number);
      body = Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 30, 0, 4, octets[0], octets[1], octets[2], octets[3]]);
      answers = 1;
    }
  }
  if (rcode === 3) { const refusal = HOST_MODE && role !== "worker" ? judge(question.name).reason : undefined; log("dns_refused", { host: question.name, ...(refusal === undefined ? {} : { reason: refusal }) }, refusalBudget(refusal)); }
  header.writeUInt16BE(0x8000 | (question.opcode << 11) | (question.recursion ? 0x0100 : 0) | 0x0080 | rcode, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(answers, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);
  return Buffer.concat([header, echoed, body]);
}
// Host mode asks the host resolver first: a name it cannot answer with public addresses (the DNS firewall's NXDOMAIN, a private address, a timeout) is NXDOMAIN here, so the sandbox sees the same list the host's resolver enforces.
// INFRA-BETA-1130 (review 2): at most LIMITS.lookupsMax upstream lookups at once (each holds a socket for up to a few seconds); past it a question is answered SERVFAIL at once, so a flood of names cannot use up the gateway.
let lookupsInFlight = 0;
function serverFailure(message, question) {
  const header = Buffer.from(message.subarray(0, 12));
  header.writeUInt16BE(0x8000 | (question.opcode << 11) | (question.recursion ? 0x0100 : 0) | 0x0080 | 2, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(0, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);
  return Buffer.concat([header, message.subarray(12, question.end)]);
}
async function answerChecked(message, localIp, role) {
  if (!HOST_MODE) return answerFor(message, localIp, role);
  const question = parseQuestion(message);
  if (question === undefined) return undefined;
  let failed = false;
  if (question.opcode === 0 && hostAllowed(question.name, role)) {
    if (lookupsInFlight >= LIMITS.lookupsMax) { log("dns_busy", { host: question.name }, "cap"); return serverFailure(message, question); }
    lookupsInFlight += 1;
    try { await resolvePublic(question.name, routeOf(question.name, role)); } catch (error) { failed = true; } finally { lookupsInFlight -= 1; }
  }
  return answerFor(message, localIp, role, failed);
}
function startNameServer(ip, cidr, role) {
  const udp = dgram.createSocket("udp4");
  udp.on("message", function (message, remote) {
    if (!peerIn(remote.address, cidr)) return;
    // An answer that is ready after the server was closed (a slow upstream lookup; a test's cleanup) is dropped: send throws on a closed socket, and that must never become an unhandled rejection.
    answerChecked(message, ip, role).then(function (reply) {
      if (reply === undefined) return;
      try { udp.send(reply, remote.port, remote.address, function () {}); } catch (error) { /* closed */ }
    }, function () {});
  });
  udp.on("error", function (error) { log("dns_error", { reason: error.code }); });
  udp.bind(DNS_PORT, ip);
  const tcp = net.createServer(function (socket) {
    if (!peerIn(socket.remoteAddress, cidr)) return socket.destroy();
    let held = Buffer.alloc(0);
    socket.setTimeout(10000, function () { socket.destroy(); });
    socket.on("error", function () {});
    // One answer at a time, in the order asked (host mode waits for the host resolver between questions).
    let chain = Promise.resolve();
    socket.on("data", function (chunk) {
      held = Buffer.concat([held, chunk]);
      if (held.length > 4096) return socket.destroy();
      while (held.length >= 2 && held.length >= 2 + held.readUInt16BE(0)) {
        const size = held.readUInt16BE(0);
        const question = Buffer.from(held.subarray(2, 2 + size));
        held = held.subarray(2 + size);
        chain = chain.then(function () { return answerChecked(question, ip, role); }).then(function (reply) {
          if (reply === undefined) return socket.destroy();
          const framed = Buffer.alloc(2);
          framed.writeUInt16BE(reply.length, 0);
          socket.write(Buffer.concat([framed, reply]));
        }, function () { socket.destroy(); });
      }
    });
  });
  tcp.on("error", function (error) { log("dns_error", { reason: error.code }); });
  tcp.listen(DNS_PORT, ip);
  return { udp: udp, tcp: tcp };
}

// ---- the way out
let open = 0;
// Host mode only: the name server judges a name and the forwarder connects to it a moment later, so a good answer is kept for 5 seconds (a refusal is never kept).
const recent = new Map();
// A name that must never be connected to, whatever answered it: cloud metadata addresses in any spelling, and anything not a public IPv4 address.
function blockedAddress(ip) {
  const text = String(ip).toLowerCase();
  if (METADATA_ADDRESSES.indexOf(text) !== -1) return true;
  const mapped = /^::ffff:([0-9.]+)$/.exec(text);
  if (mapped !== null) return blockedAddress(mapped[1]);
  return !publicAddress(text);
}
// ---- the open-phase resolver (host mode): this program's own path for names the VPC DNS firewall refuses (a project's hosts, the open phase): plain DNS to the two inbound-endpoint addresses of the separate resolver VPC (egress-policy.ts), which is not behind the firewall.
function dnsQuery(name) {
  const id = require("crypto").randomBytes(2);
  const head = Buffer.alloc(12);
  id.copy(head, 0);
  head.writeUInt16BE(0x0100, 2);
  head.writeUInt16BE(1, 4);
  const labels = name.split(".").map(function (label) { return Buffer.concat([Buffer.from([label.length]), Buffer.from(label, "latin1")]); });
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(1, 0);
  tail.writeUInt16BE(1, 2);
  return { id: id, message: Buffer.concat([head, Buffer.concat(labels), Buffer.from([0]), tail]) };
}
function dnsName(message, start) {
  const labels = [];
  let position = start;
  let next = -1;
  let hops = 0;
  for (;;) {
    if (position >= message.length) throw new Error("bad_answer");
    const length = message[position];
    if (length === 0) { if (next === -1) next = position + 1; break; }
    if ((length & 0xc0) === 0xc0) {
      if (position + 1 >= message.length || ++hops > 16) throw new Error("bad_answer");
      if (next === -1) next = position + 2;
      position = ((length & 0x3f) << 8) | message[position + 1];
      continue;
    }
    if (length > 63 || position + 1 + length > message.length || labels.length > 127) throw new Error("bad_answer");
    labels.push(message.toString("latin1", position + 1, position + 1 + length).toLowerCase());
    position += 1 + length;
  }
  return { name: labels.join("."), next: next };
}
// The A answers of a reply, following only the CNAME chain that starts at the name asked, and every name on that chain.
function parseDnsAnswer(message, id, host) {
  if (message.length < 12 || message[0] !== id[0] || message[1] !== id[1]) throw new Error("bad_answer");
  const flags = message.readUInt16BE(2);
  if ((flags & 0x8000) === 0) throw new Error("bad_answer");
  if ((flags & 0xf) === 3) throw new Error("nxdomain");
  if ((flags & 0xf) !== 0) throw new Error("upstream");
  let position = 12;
  for (let i = message.readUInt16BE(4); i > 0; i--) position = dnsName(message, position).next + 4;
  const records = [];
  for (let i = message.readUInt16BE(6); i > 0; i--) {
    const owner = dnsName(message, position);
    position = owner.next;
    if (position + 10 > message.length) throw new Error("bad_answer");
    const type = message.readUInt16BE(position);
    const size = message.readUInt16BE(position + 8);
    const data = position + 10;
    position = data + size;
    if (position > message.length) throw new Error("bad_answer");
    if (type === 1 && size === 4) records.push({ owner: owner.name, type: 1, address: message[data] + "." + message[data + 1] + "." + message[data + 2] + "." + message[data + 3] });
    else if (type === 5) records.push({ owner: owner.name, type: 5, target: dnsName(message, data).name });
  }
  const names = [host];
  let current = host;
  for (let hop = 0; hop < 8; hop++) {
    const alias = records.filter(function (record) { return record.type === 5 && record.owner === current; })[0];
    if (alias === undefined) break;
    current = alias.target;
    names.push(current);
  }
  const final = current;
  return { addresses: records.filter(function (record) { return record.type === 1 && record.owner === final; }).map(function (record) { return record.address; }), names: names };
}
// One question to one resolver: plain DNS over UDP (three seconds, then the next resolver), and over TCP when the answer is truncated. The reply must come from that resolver's own address and port.
function dnsAsk(server, message, timeoutMs) {
  // INFRA-BETA-1130 (CI): settled once. The timer, an error, a late send callback and a late answer may race; every path goes through finish(), which closes the socket at most once and never throws, and anything
  // after that is ignored (a close on a closed socket used to throw ERR_SOCKET_DGRAM_NOT_RUNNING, uncaught, which would end the gateway).
  return new Promise(function (resolve, reject) {
    const socket = dgram.createSocket("udp4");
    let settled = false;
    let timer;
    const finish = function (error, reply) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch (closeError) { /* already closed */ }
      if (error) reject(error);
      else if (reply.length >= 4 && (reply.readUInt16BE(2) & 0x0200) !== 0) dnsAskTcp(server, message).then(resolve, reject);
      else resolve(reply);
    };
    timer = setTimeout(function () { finish(new Error("unreachable")); }, timeoutMs === undefined ? 3000 : timeoutMs);
    socket.on("error", function () { finish(new Error("unreachable")); });
    socket.on("message", function (reply, remote) {
      if (settled || remote.address !== server.address || remote.port !== server.port) return;
      finish(undefined, reply);
    });
    try {
      socket.send(message, server.port, server.address, function (error) { if (error) finish(new Error("unreachable")); });
    } catch (error) {
      finish(new Error("unreachable"));
    }
  });
}
function dnsAskTcp(server, message) {
  return new Promise(function (resolve, reject) {
    const socket = net.connect({ host: server.address, port: server.port, family: 4 });
    let held = Buffer.alloc(0);
    const fail = function () { socket.destroy(); reject(new Error("unreachable")); };
    socket.setTimeout(5000, fail);
    socket.on("error", fail);
    socket.on("connect", function () {
      const framed = Buffer.alloc(2);
      framed.writeUInt16BE(message.length, 0);
      socket.write(Buffer.concat([framed, message]));
    });
    socket.on("data", function (chunk) {
      held = Buffer.concat([held, chunk]);
      if (held.length > 65537) return fail();
      if (held.length >= 2 && held.length >= 2 + held.readUInt16BE(0)) { socket.destroy(); resolve(Buffer.from(held.subarray(2, 2 + held.readUInt16BE(0)))); }
    });
  });
}
// A name on a chain of aliases that is refused under the policy in force NOW: cloud metadata always; the AI providers and the company's own gateways in the open phase, and in the restricted phase once that is on (an alias for such a name is that name).
function chainBlocked(names) {
  const policy = currentPolicy();
  const ai = policy.phase === "open" || RESTRICTED_BLOCKS_AI;
  for (let n = 0; n < names.length; n++) {
    if (listCovers(METADATA_NAMES, names[n])) return "metadata_name";
    if ((ai && listCovers(OPEN_BLOCKED, names[n])) || policy.blocked.has(names[n])) return "blocked_name";
  }
  return undefined;
}
// Why a lookup failed, as the reason a refusal is logged and worded under (round 4, N4b): a name or an address that is cloud metadata is the metadata budget's, whichever way it was reached.
function refusalReason(error) {
  const message = error && error.message;
  if (message === "metadata_address" || message === "metadata_name") return "metadata";
  if (message === "private_address" || message === "blocked_name") return message;
  return "upstream";
}
// The open-phase resolver that cannot be answered at all (not set up yet, or down) is skipped for a minute after a full round of silence, so a lookup does not wait six seconds each time before it falls back to the host's resolver.
let resolversDownUntil = 0;
async function resolveGate(host) {
  if (Date.now() < resolversDownUntil) throw new Error("unreachable");
  return resolveWith(RESOLVERS, host, true);
}
// One name, asked of each server in turn with this program's own DNS client. gate: a full round of silence skips these servers for a minute (the open-phase resolver may not be set up).
async function resolveWith(servers, host, gate) {
  let failure = new Error("upstream");
  let silent = 0;
  for (let i = 0; i < servers.length; i++) {
    const query = dnsQuery(host);
    let answer;
    try { answer = parseDnsAnswer(await dnsAsk(servers[i], query.message), query.id, host); } catch (error) {
      // The name does not exist: no other resolver will say otherwise. Anything else (no route, a bad certificate, a timeout) tries the next one.
      if (error && error.message === "nxdomain") throw error;
      if (error && error.message === "unreachable") silent += 1;
      failure = error;
      continue;
    }
    const chain = chainBlocked(answer.names);
    if (chain !== undefined) throw new Error(chain);
    if (answer.addresses.length === 0) throw new Error("unresolved");
    if (gate) resolversDownUntil = 0;
    return { addresses: answer.addresses, names: answer.names };
  }
  if (gate && silent === servers.length) resolversDownUntil = Date.now() + 60000;
  throw failure;
}
// Where the name is looked up: "gate" (the open-phase resolver, then the host's resolver when that cannot be reached) or "host" (the host's resolver, the VPC DNS firewall's base list). Either way an answer that is not entirely public addresses, or
// names a metadata address, refuses the name.
async function resolvePublic(host, route) {
  const key = (route === "gate" ? "d:" : "h:") + host;
  if (HOST_MODE) {
    const kept = recent.get(key);
    if (kept !== undefined && Date.now() - kept.at < 5000) {
      // A kept answer is checked again against the policy in force now (round 3, S2): the chain of names it came through may be refused in this phase though it was not in the one it was kept in.
      const kept_chain = chainBlocked(kept.names);
      if (kept_chain !== undefined) throw new Error(kept_chain);
      return kept.addresses;
    }
  }
  let addresses;
  let names = [host];
  if (route === "gate" && RESOLVERS.length > 0) {
    try { const found = await resolveGate(host); addresses = found.addresses; names = found.names; } catch (error) {
      if (error && (error.message === "blocked_name" || error.message === "metadata_name" || error.message === "nxdomain")) throw error;
    }
  }
  if (addresses === undefined && HOST_RESOLVERS.length > 0) {
    // The host route (and the open phase's fallback): the VPC resolver, asked directly. Its NXDOMAIN is the DNS firewall's refusal; silence is a failure, never a wait on getaddrinfo.
    const found = await resolveWith(HOST_RESOLVERS, host, false);
    addresses = found.addresses;
    names = found.names;
  }
  if (addresses === undefined) {
    const found = await dns.promises.lookup(host, { all: true, family: 4 });
    if (found.length === 0) throw new Error("unresolved");
    addresses = found.map(function (entry) { return entry.address; });
  }
  // One bad answer is enough to refuse the name: a name that points into a private range, or at cloud metadata, is not a public site.
  for (let i = 0; i < addresses.length; i++) {
    if (METADATA_ADDRESSES.indexOf(String(addresses[i]).toLowerCase()) !== -1) throw new Error("metadata_address");
    if (blockedAddress(addresses[i])) throw new Error("private_address");
  }
  if (HOST_MODE) {
    if (recent.size > 512) recent.clear();
    recent.set(key, { at: Date.now(), addresses: addresses, names: names });
  }
  return addresses;
}
function connectOne(address, port) {
  return new Promise(function (resolve, reject) {
    const socket = net.connect({ host: address, port: port, family: 4 });
    const timer = setTimeout(function () { socket.destroy(); reject(new Error("timeout")); }, LIMITS.connectMs);
    socket.once("connect", function () { clearTimeout(timer); socket.removeAllListeners("error"); resolve(socket); });
    socket.once("error", function (error) { clearTimeout(timer); reject(error); });
  });
}
async function connectPublic(host, port, route) {
  const addresses = await resolvePublic(host, route);
  let failure = new Error("unreachable");
  for (let i = 0; i < addresses.length; i++) {
    try { return await connectOne(addresses[i], port); } catch (error) { failure = error; }
  }
  throw failure;
}
// Sandbox tunnels that the policy allowed only because of the open phase or a project host: re-judged twice a second while any is live, and cut when the policy no longer allows them (a download started in Get ready does not outlive the switch).
const live = new Set();
let sweeper;
function sweep() {
  if (live.size === 0) { clearInterval(sweeper); sweeper = undefined; return; }
  live.forEach(function (entry) {
    const verdict = judge(entry.host);
    if (!verdict.allowed || verdict.kind === "base") { live.delete(entry); entry.left.destroy(); entry.right.destroy(); }
  });
}
// A connection that was judged, looked up and dialled while the policy changed (round 2, F1): judged again just before the first byte goes out, with the rule the sweep uses. A name that is no longer allowed, or that was let in only
// by the open phase or a project host and is now only the base list's, goes nowhere.
function stillAllowed(host, kind) {
  const verdict = judge(host);
  return verdict.allowed && !(verdict.kind === "base" && kind !== "base");
}
function track(left, right, meta) {
  if (meta === undefined || meta.kind === "base") return;
  const entry = { left: left, right: right, host: meta.host };
  live.add(entry);
  const done = function () { live.delete(entry); };
  left.once("close", done);
  right.once("close", done);
  if (sweeper === undefined) { sweeper = setInterval(sweep, 500); if (sweeper.unref) sweeper.unref(); }
}
function tie(left, right, meta) {
  const end = function () { left.destroy(); right.destroy(); };
  left.on("error", end);
  right.on("error", end);
  left.on("close", end);
  right.on("close", end);
  left.setTimeout(LIMITS.idleMs, end);
  right.setTimeout(LIMITS.idleMs, end);
  track(left, right, meta);
  left.pipe(right);
  right.pipe(left);
}

// The server name in a TLS ClientHello, or why there is none.
function serverNameOf(buffer) {
  if (buffer.length < 5) return { more: true };
  if (buffer[0] !== 0x16 || buffer[1] !== 3) return { error: "not_tls" };
  const recordLength = buffer.readUInt16BE(3);
  if (recordLength < 40 || recordLength > 16384) return { error: "bad_record" };
  if (buffer.length < 5 + recordLength) return { more: true };
  if (buffer[5] !== 1) return { error: "not_client_hello" };
  const helloLength = (buffer[6] << 16) | (buffer[7] << 8) | buffer[8];
  if (helloLength + 4 > recordLength) return { error: "fragmented_hello" };
  const end = 5 + 4 + helloLength;
  let offset = 5 + 4 + 2 + 32;
  const need = function (size) { return offset + size <= end; };
  if (!need(1)) return { error: "bad_hello" };
  offset += 1 + buffer[offset];
  if (!need(2)) return { error: "bad_hello" };
  offset += 2 + buffer.readUInt16BE(offset);
  if (!need(1)) return { error: "bad_hello" };
  offset += 1 + buffer[offset];
  if (!need(2)) return { error: "no_name" };
  const extensionsEnd = offset + 2 + buffer.readUInt16BE(offset);
  offset += 2;
  if (extensionsEnd > end) return { error: "bad_hello" };
  while (offset + 4 <= extensionsEnd) {
    const type = buffer.readUInt16BE(offset);
    const length = buffer.readUInt16BE(offset + 2);
    offset += 4;
    if (offset + length > extensionsEnd) return { error: "bad_hello" };
    if (type === 0) {
      if (length < 5) return { error: "bad_name" };
      const listEnd = offset + 2 + buffer.readUInt16BE(offset);
      let cursor = offset + 2;
      if (listEnd > offset + length) return { error: "bad_name" };
      while (cursor + 3 <= listEnd) {
        const nameType = buffer[cursor];
        const nameLength = buffer.readUInt16BE(cursor + 1);
        cursor += 3;
        if (cursor + nameLength > listEnd) return { error: "bad_name" };
        if (nameType === 0) return { name: buffer.toString("latin1", cursor, cursor + nameLength).toLowerCase().replace(/\.$/, "") };
        cursor += nameLength;
      }
    }
    offset += length;
  }
  return { error: "no_name" };
}

function startTlsForwarder(ip, cidr, role) {
  const server = net.createServer(function (client) {
    if (!peerIn(client.remoteAddress, cidr)) return client.destroy();
    if (open >= LIMITS.maxConnections) return client.destroy();
    open += 1;
    client.on("close", function () { open -= 1; });
    client.on("error", function () {});
    let held = Buffer.alloc(0);
    let decided = false;
    const timer = setTimeout(function () { client.destroy(); }, LIMITS.helloMs);
    const refuse = function (reason, host) {
      decided = true;
      clearTimeout(timer);
      stats.webRefused += 1;
      log("refused", { port: 443, reason: reason, host: host }, refusalBudget(reason));
      client.destroy();
    };
    client.on("data", function onData(chunk) {
      if (decided) return;
      held = Buffer.concat([held, chunk]);
      const parsed = serverNameOf(held);
      if (parsed.more) return held.length > 16389 ? refuse("bad_record") : undefined;
      if (parsed.error) return refuse(parsed.error);
      const verdict = decide(parsed.name, role);
      if (!verdict.allowed) return refuse(verdict.reason || "not_allowed", parsed.name);
      decided = true;
      clearTimeout(timer);
      client.pause();
      client.removeListener("data", onData);
      connectPublic(parsed.name, 443, verdict.route).then(function (upstream) {
        if (HOST_MODE && role !== "worker" && !stillAllowed(parsed.name, verdict.kind)) {
          stats.webRefused += 1;
          log("refused", { port: 443, reason: "policy_changed", host: parsed.name }, "refused");
          upstream.destroy();
          client.destroy();
          return;
        }
        stats.webAllowed += 1;
        noteAllowed(parsed.name, 443, role !== "worker" ? verdict : undefined);
        upstream.write(held);
        tie(client, upstream, { host: parsed.name, kind: verdict.kind });
        client.resume();
      }, function (error) {
        stats.webRefused += 1;
        const why = refusalReason(error);
        log("refused", { port: 443, reason: why, host: parsed.name }, refusalBudget(why));
        client.destroy();
      });
    });
  });
  server.on("error", function (error) { log("listen_error", { port: 443, reason: error.code }); });
  server.listen(TLS_PORT, ip);
  return server;
}

// Port 80: every request is read and judged on its own, so a connection kept open cannot change its Host after the first.
function startPlainForwarder(ip, cidr, role) {
  const server = http.createServer({ maxHeaderSize: 16384 }, function (request, response) {
    const refuse = function (status, reason, host) {
      stats.webRefused += 1;
      log("refused", { port: 80, reason: reason, host: host }, refusalBudget(reason));
      response.writeHead(status, { "content-type": "text/plain", connection: "close" });
      response.end((REFUSAL_WORDS[reason] || "Blocked by Rovara: this address is not allowed.") + "\n");
    };
    if (!peerIn(request.socket.remoteAddress, cidr)) return request.socket.destroy();
    const hosts = request.headersDistinct && request.headersDistinct.host;
    if (!hosts || hosts.length !== 1) return refuse(400, "bad_host");
    const host = hosts[0].toLowerCase().replace(/:80$/, "").replace(/\.$/, "");
    const verdict = decide(host, role);
    if (!verdict.allowed) return refuse(403, verdict.reason || "not_allowed", host);
    if (typeof request.url !== "string" || request.url.charAt(0) !== "/") return refuse(400, "bad_target", host);
    if (request.headers.upgrade !== undefined) return refuse(400, "upgrade", host);
    resolvePublic(host, verdict.route).then(function (addresses) {
      if (HOST_MODE && role !== "worker" && !stillAllowed(host, verdict.kind)) return refuse(403, "policy_changed", host);
      stats.webAllowed += 1;
      noteAllowed(host, 80, role !== "worker" ? verdict : undefined);
      const headers = Object.assign({}, request.headers);
      delete headers.connection;
      delete headers["proxy-connection"];
      delete headers["keep-alive"];
      const upstream = http.request({ host: addresses[0], port: 80, method: request.method, path: request.url, headers: headers, agent: false, timeout: LIMITS.connectMs }, function (answer) {
        response.writeHead(answer.statusCode || 502, answer.headers);
        answer.pipe(response);
      });
      upstream.setTimeout(LIMITS.idleMs, function () { upstream.destroy(); });
      upstream.on("error", function () { if (!response.headersSent) response.writeHead(502); response.end(); });
      track(request.socket, upstream, { host: host, kind: verdict.kind });
      request.pipe(upstream);
    }, function (error) {
      refuse(403, refusalReason(error), host);
    });
  });
  server.headersTimeout = 10000;
  server.requestTimeout = 600000;
  server.maxConnections = LIMITS.maxConnections;
  server.on("clientError", function (error, socket) { socket.destroy(); });
  server.on("error", function (error) { log("listen_error", { port: 80, reason: error.code }); });
  server.listen(PLAIN_PORT, ip);
  return server;
}

// ---- the Docker daemon's proxy (host mode, lane L4-NETG3): see the header
// S3 in any spelling: a label that is "s3" or starts with "s3-" or "s3express", under amazonaws.com (the bucket can be a label of the name or the path, so a bucket cannot be told apart from another).
// The one S3 host a registry pull needs is ECR's layer bucket, spelled out exactly.
function s3Host(host) {
  if (!/\.amazonaws\.com(\.cn)?$/.test(host)) return false;
  const labels = host.split(".");
  for (let i = 0; i < labels.length; i++) if (labels[i] === "s3" || labels[i].indexOf("s3-") === 0 || labels[i].indexOf("s3express") === 0) return true;
  return false;
}
// The region in the bucket's name is the region of the host: anyone can register a bucket called prod-anything-starport-layer-bucket, but not the one AWS owns for a region (the back-reference ties the two).
const ECR_LAYER_BUCKET = /^prod-([a-z0-9-]{1,40})-starport-layer-bucket\.s3\.\1\.amazonaws\.com$/;
function proxyAllowed(host) {
  if (!validName(host)) return false;
  if (s3Host(host) && !ECR_LAYER_BUCKET.test(host)) return false;
  return hostAllowed(host, "worker");
}
function startDaemonProxy(ip) {
  const peer = PROXY.peer;
  const refuseSocket = function (socket, status, reason, host) {
    stats.webRefused += 1;
    log("proxy_refused", { reason: reason, host: host }, "refused");
    socket.end("HTTP/1.1 " + status + " " + (status === 403 ? "Forbidden" : "Bad Request") + "\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
  };
  const server = http.createServer({ maxHeaderSize: 16384 }, function (request, response) {
    if (!peerIn(request.socket.remoteAddress, peer)) return request.socket.destroy();
    const refuse = function (status, reason, host) {
      stats.webRefused += 1;
      log("proxy_refused", { reason: reason, host: host }, "refused");
      response.writeHead(status, { "content-type": "text/plain", connection: "close" });
      response.end("not allowed\n");
    };
    if (request.method !== "GET" && request.method !== "HEAD") return refuse(405, "method");
    let target;
    try { target = new URL(request.url); } catch (error) { return refuse(400, "bad_target"); }
    if (target.protocol !== "http:" || (target.port !== "" && target.port !== "80") || target.username !== "" || target.password !== "") return refuse(403, "not_plain_http");
    const host = target.hostname.toLowerCase().replace(/\.$/, "");
    if (!proxyAllowed(host)) return refuse(403, "not_allowed", host);
    if (request.headers.upgrade !== undefined) return refuse(400, "upgrade", host);
    resolvePublic(host, "host").then(function (addresses) {
      stats.webAllowed += 1;
      const headers = Object.assign({}, request.headers);
      ["connection", "proxy-connection", "keep-alive", "proxy-authorization", "proxy-authenticate", "te", "trailer", "transfer-encoding"].forEach(function (name) { delete headers[name]; });
      headers.host = host;
      const upstream = http.request({ host: addresses[0], port: 80, method: request.method, path: target.pathname + target.search, headers: headers, agent: false, timeout: LIMITS.connectMs }, function (answer) {
        response.writeHead(answer.statusCode || 502, answer.headers);
        answer.pipe(response);
      });
      upstream.setTimeout(LIMITS.idleMs, function () { upstream.destroy(); });
      upstream.on("error", function () { if (!response.headersSent) response.writeHead(502); response.end(); });
      upstream.end();
    }, function (error) {
      refuse(403, refusalReason(error), host);
    });
  });
  server.on("connect", function (request, socket, head) {
    socket.on("error", function () {});
    if (!peerIn(socket.remoteAddress, peer)) return socket.destroy();
    if (open >= LIMITS.maxConnections) return socket.destroy();
    const match = /^([a-z0-9.-]{1,253}):([0-9]{1,5})$/i.exec(String(request.url));
    if (match === null) return refuseSocket(socket, 400, "bad_target");
    const host = match[1].toLowerCase().replace(/\.$/, "");
    if (match[2] !== "443") return refuseSocket(socket, 403, "port", host);
    if (!proxyAllowed(host)) return refuseSocket(socket, 403, "not_allowed", host);
    open += 1;
    socket.on("close", function () { open -= 1; });
    connectPublic(host, 443, "host").then(function (upstream) {
      stats.webAllowed += 1;
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length > 0) upstream.write(head);
      tie(socket, upstream);
    }, function (error) {
      refuseSocket(socket, 403, refusalReason(error), host);
    });
  });
  server.headersTimeout = 10000;
  server.requestTimeout = 600000;
  server.maxConnections = LIMITS.maxConnections;
  server.on("clientError", function (error, socket) { socket.destroy(); });
  server.on("error", function (error) { log("listen_error", { port: PROXY_PORT, reason: error.code }); });
  server.listen(PROXY_PORT, ip);
  return server;
}

// ---- the callback relay: the worker's calls to the broker, and only those
// Four families. (1) The operation callbacks, POST. (2) The model proxy (lane L9a): POST to the three model routes; the broker's proxy holds the
// model key and the worker holds only a short-lived token. (3) GET /v1/internal/model-access, where the worker asks for that token with its callback
// capability. The relay stamps the worker's own workspace id on (2) and (3) and removes any such header the worker sent, so a token taken from one
// worker is refused when another worker's relay carries it. (4) A stage's sources: the two context-tools routes and the one MCP endpoint, stamped the same way.
const CALLBACK_PATH = /^\/v1\/internal\/(workspaces|project-setups)\/([A-Za-z0-9-]{1,64})\/operations\/([A-Za-z0-9._-]{1,128})\/([a-z0-9][a-z0-9\/_-]{0,120})$/;
const MODEL_ACCESS_PATH = /^\/v1\/internal\/model-access(\?slot=[a-z0-9][a-z0-9_-]{0,31})?$/;
const DESIGN_REVIEW_PACKET_PATH = /^\/v1\/internal\/design-review\/packet\?slot=[a-z0-9][a-z0-9_-]{0,31}$/;
const CONTEXT_TOOLS_LIST_PATH = /^\/v1\/internal\/context-tools$/;
const CONTEXT_TOOLS_CALL_PATH = /^\/v1\/internal\/context-tools\/call$/;
// The same tools as ONE MCP server for the agent's own MCP client (streamable HTTP in its JSON-answer form): POST on one exact path, the workspace stamped.
// No GET stream and no session to end, so GET and DELETE are refused here.
const GATEWAY_MCP_PATH = /^\/v1\/internal\/mcp$/;
const MODEL_PROXY_PATH = /^\/v1\/internal\/model-proxy\/v1\/(messages|responses|chat\/completions)(\?beta=true)?$/;
const WORKSPACE_STAMP = "x-rovara-workspace";
const MODEL_TIMEOUT_MS = 600000;
const HOP = ["connection", "keep-alive", "proxy-connection", "transfer-encoding", "te", "trailer", "upgrade", "host", "content-length"];
// What a request may be: { kind } when relayed, { status, reason } when refused.
function callbackRoute(method, url, workspaceId) {
  const target = url || "";
  if (MODEL_ACCESS_PATH.test(target)) return method === "GET" ? { kind: "model-access" } : { status: 405, reason: "method_not_allowed" };
  if (DESIGN_REVIEW_PACKET_PATH.test(target)) return method === "GET" ? { kind: "packet" } : { status: 405, reason: "method_not_allowed" };
  if (CONTEXT_TOOLS_LIST_PATH.test(target)) return method === "GET" ? { kind: "context-tools" } : { status: 405, reason: "method_not_allowed" };
  if (CONTEXT_TOOLS_CALL_PATH.test(target)) return method === "POST" ? { kind: "context-tools" } : { status: 405, reason: "method_not_allowed" };
  if (GATEWAY_MCP_PATH.test(target)) return method === "POST" ? { kind: "mcp" } : { status: 405, reason: "method_not_allowed" };
  if (MODEL_PROXY_PATH.test(target)) return method === "POST" ? { kind: "model-call" } : { status: 405, reason: "method_not_allowed" };
  if (method !== "POST") return { status: 405, reason: "method_not_allowed" };
  const match = CALLBACK_PATH.exec(target);
  if (match === null) return { status: 404, reason: "path_not_allowed" };
  if (match[1] === "workspaces" && match[2] !== workspaceId) return { status: 403, reason: "other_workspace" };
  return { kind: "callback" };
}
function relayCallback(request, response) {
  if (!peerIn(request.socket.remoteAddress, config.nets.worker)) return request.socket.destroy();
  const refuse = function (status, reason) {
    log("callback_refused", { reason: reason });
    response.writeHead(status, { "content-type": "application/json", connection: "close" });
    response.end(JSON.stringify({ error: { code: reason } }));
  };
  const route = callbackRoute(request.method, request.url, config.callback.workspaceId);
  if (route.status) return refuse(route.status, route.reason);
  const chunks = [];
  let size = 0;
  request.on("data", function (chunk) {
    size += chunk.length;
    if (size > LIMITS.maxBodyBytes) { request.destroy(); return; }
    chunks.push(chunk);
  });
  request.on("error", function () {});
  request.on("end", function () {
    const body = Buffer.concat(chunks);
    const headers = {};
    Object.keys(request.headers).forEach(function (name) { if (HOP.indexOf(name) === -1 && name !== WORKSPACE_STAMP) headers[name] = request.headers[name]; });
    if (route.kind !== "callback") headers[WORKSPACE_STAMP] = config.callback.workspaceId;
    headers.host = config.callback.hostHeader;
    headers["content-length"] = String(body.length);
    headers.connection = "close";
    const targets = config.callback.targets || [];
    const attempt = function (index) {
      if (index >= targets.length) return refuse(502, "broker_unreachable");
      const target = targets[index];
      const options = Object.assign({ method: request.method, path: request.url, headers: headers, agent: false, timeout: route.kind === "model-call" ? MODEL_TIMEOUT_MS : 60000 }, target.unix ? { socketPath: target.unix } : { host: target.host, port: target.port });
      const upstream = http.request(options, function (answer) {
        const out = { "content-type": answer.headers["content-type"] || "application/json", connection: "close" };
        if (answer.headers["retry-after"]) out["retry-after"] = answer.headers["retry-after"];
        if (answer.headers["cache-control"]) out["cache-control"] = answer.headers["cache-control"];
        response.writeHead(answer.statusCode || 502, out);
        answer.pipe(response);
        // A worker that goes away ends the broker's call, which stops the provider's.
        response.on("close", function () { answer.destroy(); upstream.destroy(); });
      });
      upstream.on("timeout", function () { upstream.destroy(new Error("timeout")); });
      upstream.on("error", function () { if (!response.headersSent) attempt(index + 1); else response.destroy(); });
      upstream.end(body);
    };
    attempt(0);
  });
}
function startCallbackRelay(ip) {
  const server = http.createServer({ maxHeaderSize: 16384 }, relayCallback);
  server.headersTimeout = 10000;
  server.requestTimeout = 120000;
  server.on("clientError", function (error, socket) { socket.destroy(); });
  server.on("error", function (error) { log("listen_error", { port: config.callback.port, reason: error.code }); });
  server.listen(config.callback.port, ip);
  return server;
}

// ---- the published port: the broker reaches the worker through here
function startIngress(ip) {
  const server = net.createServer(function (client) {
    if (!peerIn(client.remoteAddress, config.nets.external)) return client.destroy();
    client.on("error", function () {});
    dns.promises.lookup(config.ingress.target, { family: 4 }).then(function (found) {
      if (!inCidr(found.address, config.nets.worker)) return client.destroy();
      const upstream = net.connect({ host: found.address, port: config.ingress.targetPort, family: 4 });
      upstream.on("error", function () { client.destroy(); });
      upstream.once("connect", function () { tie(client, upstream); });
    }, function () { client.destroy(); });
  });
  server.maxConnections = 64;
  server.on("error", function (error) { log("listen_error", { port: config.ingress.port, reason: error.code }); });
  server.listen(config.ingress.port, ip);
}

// The other ports a client commonly dials (ssh, databases, mail): nothing is forwarded, and a connection is answered with one line of words and closed, so the client says why instead of hanging. Sandbox network only.
// INFRA-BETA-1130: bounded. At most LIMITS.refusedMax of these connections are open at once over all the ports (past it a new one is closed at once, no words, logged under its own small budget so a flood cannot hide
// other refusals), and each is closed LIMITS.refusedIdleMs after it was accepted, whatever the client sends or does not send.
let refusedOpen = 0;
const HTTP_REQUEST_LINE = /^(GET|HEAD|POST|PUT|DELETE|PATCH|OPTIONS|CONNECT|TRACE) /;
function startRefusedPorts(ip, cidr) {
  return REFUSED_PORTS.map(function (port) {
    const server = net.createServer(function (socket) {
      socket.on("error", function () {});
      if (!peerIn(socket.remoteAddress, cidr)) return socket.destroy();
      if (refusedOpen >= LIMITS.refusedMax) { log("refused", { port: port, reason: "port_cap" }, "cap"); return socket.destroy(); }
      refusedOpen += 1;
      // An absolute deadline from accept (review: an idle limit is reset by every byte, so a trickling client could hold a slot): whatever the client sends is read and dropped, and the socket is gone at the deadline.
      const deadline = setTimeout(function () { socket.destroy(); }, LIMITS.refusedIdleMs);
      socket.once("close", function () { clearTimeout(deadline); refusedOpen -= 1; });
      stats.webRefused += 1;
      log("refused", { port: port, reason: "port" }, "refused");
      // A client that speaks HTTP (a request line within LIMITS.refusedPeekMs, 250 ms) gets a real 403 status line: bare words read as an HTTP/0.9 success to tools that allow it, so a call to http://host:8080 looked like it worked.
      // Any other client (silent, a server-first protocol, a TLS hello) gets the words and a close, as before. Whatever the client sends is read and dropped.
      let answered = false;
      const answer = function (first) {
        if (answered || socket.destroyed) return;
        answered = true;
        clearTimeout(peek);
        if (first !== undefined && HTTP_REQUEST_LINE.test(first.toString("latin1", 0, 16))) {
          const body = PORT_WORDS + "\n";
          socket.end("HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: " + Buffer.byteLength(body) + "\r\nconnection: close\r\n\r\n" + body);
        } else socket.end(PORT_WORDS + "\r\n");
      };
      const peek = setTimeout(answer, LIMITS.refusedPeekMs);
      socket.once("close", function () { clearTimeout(peek); });
      socket.on("data", function (chunk) { answer(chunk); });
    });
    server.on("error", function (error) { log("listen_error", { port: port, reason: error.code }); });
    server.listen(port, ip);
    return server;
  });
}
// What one network's role gets: its name server and its TLS and plain forwarders, all judged for that role (a sandbox also gets the words for the other ports).
function startNetwork(role, ip, cidr) {
  return { role: role, dns: startNameServer(ip, cidr, role), tls: startTlsForwarder(ip, cidr, role), plain: startPlainForwarder(ip, cidr, role), refused: HOST_MODE ? startRefusedPorts(ip, cidr) : [] };
}
function main() {
  const addresses = localAddresses();
  if (HOST_MODE) {
    // Two networks, one role: the sandboxes. No worker network, relay or ingress (the worker is on the host's own network).
    if (addresses.sandbox.length === 0 || addresses.external.length === 0 || addresses.worker.length !== 0) {
      process.stderr.write("egress gateway: the sandbox and external networks must be attached, and no other\n");
      process.exit(2);
    }
    const hosted = [];
    addresses.sandbox.forEach(function (ip) { hosted.push(startNetwork("sandbox", ip, config.nets.sandbox)); });
    // The Docker daemon's proxy answers on the EXTERNAL address only, and only the host's own address on that network.
    if (PROXY !== undefined) addresses.external.forEach(function (ip) { hosted.push({ role: "daemon-proxy", proxy: startDaemonProxy(ip) }); });
    if (QUIET) return hosted;
    process.on("uncaughtException", function (error) { log("error", { reason: String(error && error.code) }); });
    const flusher = setInterval(flushDropped, LOG_WINDOW_MS);
    if (flusher.unref) flusher.unref();
    process.on("SIGTERM", function () { process.exit(0); });
    process.stdout.write(JSON.stringify({ component: "egress-gateway", event: "ready", mode: "host", sandbox: addresses.sandbox }) + "\n");
    return hosted;
  }
  if (addresses.worker.length === 0 || addresses.sandbox.length === 0 || addresses.external.length === 0) {
    process.stderr.write("egress gateway: the three networks are not all attached\n");
    process.exit(2);
  }
  const started = [];
  addresses.worker.forEach(function (ip) { started.push(startNetwork("worker", ip, config.nets.worker)); startCallbackRelay(ip); });
  addresses.sandbox.forEach(function (ip) { started.push(startNetwork("sandbox", ip, config.nets.sandbox)); });
  addresses.external.forEach(function (ip) { startIngress(ip); });
  if (QUIET) return started;
  process.on("uncaughtException", function (error) { log("error", { reason: String(error && error.code) }); });
  process.on("SIGTERM", function () { process.exit(0); });
  process.stdout.write(JSON.stringify({ component: "egress-gateway", event: "ready", worker: addresses.worker, sandbox: addresses.sandbox }) + "\n");
  return started;
}

if (process.env.ROVARA_GW_LIBRARY === "1") {
  module.exports = { callbackRoute: callbackRoute, startCallbackRelay: startCallbackRelay, hostAllowed: hostAllowed, startTlsForwarder: startTlsForwarder, startPlainForwarder: startPlainForwarder, startDaemonProxy: startDaemonProxy, proxyAllowed: proxyAllowed, s3Host: s3Host, main: main, validName: validName, publicAddress: publicAddress, patternCovers: patternCovers, judge: judge, currentPolicy: currentPolicy, testLines: testLines, logNow: log, flushDropped: flushDropped, parseDnsAnswer: parseDnsAnswer, dnsQuery: dnsQuery, dnsAsk: dnsAsk, resolvePublic: resolvePublic, blockedAddress: blockedAddress, sweep: sweep, serverNameOf: serverNameOf, answerFor: answerFor, peerIn: peerIn, parseQuestion: parseQuestion, inCidr: inCidr, stats: stats };
} else {
  main();
}
`;
