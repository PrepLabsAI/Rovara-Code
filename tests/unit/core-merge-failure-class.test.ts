// A failed pass is named by one of a fixed list of words, chosen from the error's name, code and HTTP status number only.
import { describe, expect, it } from "vitest";
import { agentXError, HostRateLimitError } from "@agentx/contracts";
import { PASS_FAILURE_CLASSES, failureClassOf } from "../../packages/broker/src/core/merge/failure-class.js";

const named = (name: string, message = "m"): Error => Object.assign(new Error(message), { name });

describe("failureClassOf", () => {
  it("names a spent time slice, a spent request allowance and an abort", () => {
    expect(failureClassOf(named("GithubBudgetExhaustedError"))).toBe("budget_exhausted");
    expect(failureClassOf(named("TrackingRequestCapError"))).toBe("request_cap");
    expect(failureClassOf(named("AbortError"))).toBe("timeout");
    expect(failureClassOf(named("TimeoutError"))).toBe("timeout");
  });
  it("names GitHub's refusals by status number alone", () => {
    for (const [status, word] of [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [422, "rejected"], [502, "github_unavailable"]] as const) {
      expect(failureClassOf(agentXError("RUNTIME_UNAVAILABLE", `GitHub pull request lookup failed with HTTP ${status}`))).toBe(word);
    }
    expect(failureClassOf(agentXError("RUNTIME_UNAVAILABLE", "GitHub answered for another pull request"))).toBe("runtime_unavailable");
  });
  it("names a missing connection, a bad configuration and an answer that does not parse", () => {
    expect(failureClassOf(agentXError("GITHUB_NOT_CONNECTED", "x"))).toBe("github_not_connected");
    expect(failureClassOf(agentXError("CONFIG_INVALID", "the pull request is not linked to this task"))).toBe("config_invalid");
    expect(failureClassOf(named("ZodError"))).toBe("unreadable_answer");
    expect(failureClassOf(new SyntaxError("Unexpected token"))).toBe("unreadable_answer");
  });
  it("names a rate limit", () => {
    expect(failureClassOf(new HostRateLimitError(Date.now() + 60_000))).toBe("rate_limited");
  });
  it("never returns the error's own words: anything else is unknown, and every answer is on the list", () => {
    for (const error of [new Error("ghs_SECRET leaked here"), "a string", undefined, null, { message: "ghs_SECRET" }]) {
      const word = failureClassOf(error);
      expect(word).toBe("unknown");
      expect(PASS_FAILURE_CLASSES).toContain(word);
    }
  });
  it("an error's own name or code that is a built-in object key (constructor, toString) is not a class, and a name outranks a code and a status", () => {
    for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) expect(failureClassOf(named(name, "HTTP 500"))).toBe("github_unavailable");
    expect(failureClassOf(Object.assign(new Error("x"), { code: "constructor" }))).toBe("unknown");
    expect(failureClassOf(Object.assign(named("TimeoutError", "HTTP 403 ghs_SECRET"), { code: "CONFIG_INVALID" }))).toBe("timeout");
    expect(failureClassOf(Object.assign(new Error("HTTP 403 ghs_SECRET"), { code: "CONFIG_INVALID" }))).toBe("config_invalid");
  });
});
