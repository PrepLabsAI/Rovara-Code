// Which control-plane answers are final (told at once) and which are worth another delivery.
import { describe, expect, it } from "vitest";
import { ServiceRequestError, abandonmentReport, isPermanentRefusal, leftForRedelivery } from "../../packages/slack-service/src/error-fields.js";

describe("isPermanentRefusal", () => {
  it("is true for a refusal the control plane will repeat", () => {
    expect(isPermanentRefusal(new ServiceRequestError("x", 403, "FORBIDDEN"))).toBe(true);
    expect(isPermanentRefusal(new ServiceRequestError("x", 400, "CONFIG_INVALID"))).toBe(true);
    expect(isPermanentRefusal(new ServiceRequestError("x", 401, undefined))).toBe(true);
    expect(isPermanentRefusal(Object.assign(new Error("x"), { code: "FORBIDDEN" }))).toBe(true);
  });

  it("is false for transient or unknown failures, so they keep their retries", () => {
    expect(isPermanentRefusal(new ServiceRequestError("x", 503, "RUNTIME_UNAVAILABLE"))).toBe(false);
    expect(isPermanentRefusal(new ServiceRequestError("x", 409, "WORKSPACE_BUSY"))).toBe(false);
    expect(isPermanentRefusal(new ServiceRequestError("x", 429, undefined))).toBe(false);
    expect(isPermanentRefusal(new Error("control plane unavailable"))).toBe(false);
    expect(isPermanentRefusal(undefined)).toBe(false);
  });
});

describe("leftForRedelivery", () => {
  it("leaves only a transient failure on a non-final delivery for SQS", () => {
    expect(leftForRedelivery(new Error("control plane unavailable"), false)).toBe(true);
    expect(leftForRedelivery(new Error("control plane unavailable"), true)).toBe(false);
    expect(leftForRedelivery(new ServiceRequestError("x", 403, "FORBIDDEN"), false)).toBe(false);
  });
});

describe("abandonmentReport", () => {
  it("says a refusal with its status and code and the control plane's own words", () => {
    expect(abandonmentReport(new ServiceRequestError("call failed: FORBIDDEN no company", 403, "FORBIDDEN", "no company"))).toEqual({
      event: "request.refused", fields: { errorName: "ServiceRequestError", status: 403, errorCode: "FORBIDDEN" }, text: "no company" });
  });

  it("keeps the old abandonment words for any other failure", () => {
    expect(abandonmentReport(new Error("control plane unavailable"))).toEqual({ event: "request.abandoned", fields: { errorName: "Error" }, text: "control plane unavailable" });
    expect(abandonmentReport("odd").text).toBe("unknown error");
    expect(abandonmentReport(new Error("x".repeat(600))).text).toBe(`${"x".repeat(500)}…`);
  });
});
