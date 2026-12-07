// Which control-plane answers are final (told at once) and which are worth another delivery.
import { describe, expect, it } from "vitest";
import { UNEXPECTED_REQUEST_MESSAGE } from "../../packages/broker/src/aws/broker-shared.js";
import { NO_COMPANY_REFUSED } from "../../packages/broker/src/aws/company-layout.js";
import { BROKER_UNEXPECTED_ERROR_TEXT, GENERIC_FAILURE_TEXT, NO_PROJECT_TEXT, ServiceRequestError, abandonmentReport, isPermanentRefusal, leftForRedelivery } from "../../packages/slack-service/src/error-fields.js";

describe("isPermanentRefusal", () => {
  it("is true for the control plane's own refusals that a retry cannot change", () => {
    expect(isPermanentRefusal(new ServiceRequestError("x", 403, "FORBIDDEN"))).toBe(true);
    expect(isPermanentRefusal(new ServiceRequestError("x", 400, "CONFIG_INVALID"))).toBe(true);
    expect(isPermanentRefusal(new ServiceRequestError("x", 404, "NOT_FOUND"))).toBe(true);
    expect(isPermanentRefusal(new ServiceRequestError("x", 400, "SOME_OTHER_CODE"))).toBe(true);
  });

  it("is false for the broker's catch-all answer to an error it did not recognise, which is often transient", () => {
    expect(BROKER_UNEXPECTED_ERROR_TEXT).toBe(UNEXPECTED_REQUEST_MESSAGE);
    expect(isPermanentRefusal(new ServiceRequestError("x", 400, "CONFIG_INVALID", BROKER_UNEXPECTED_ERROR_TEXT))).toBe(false);
    expect(leftForRedelivery(new ServiceRequestError("x", 400, "CONFIG_INVALID", BROKER_UNEXPECTED_ERROR_TEXT), false)).toBe(true);
  });

  it("is false for a bare 401 or 403 with no code, a transient answer, and anything that is not a ServiceRequestError", () => {
    expect(isPermanentRefusal(new ServiceRequestError("x", 403, undefined))).toBe(false);
    expect(isPermanentRefusal(new ServiceRequestError("x", 401, undefined))).toBe(false);
    expect(isPermanentRefusal(new ServiceRequestError("x", 400, undefined))).toBe(false);
    expect(isPermanentRefusal(new ServiceRequestError("x", 503, "RUNTIME_UNAVAILABLE"))).toBe(false);
    expect(isPermanentRefusal(new ServiceRequestError("x", 409, "WORKSPACE_BUSY"))).toBe(false);
    expect(isPermanentRefusal(new ServiceRequestError("x", 429, undefined))).toBe(false);
    expect(isPermanentRefusal(Object.assign(new Error("x"), { status: 403 }))).toBe(false);
    expect(isPermanentRefusal(Object.assign(new Error("x"), { status: 403, code: "FORBIDDEN" }))).toBe(false);
    expect(isPermanentRefusal(Object.assign(new Error("x"), { status: 401, code: "invalid_api_key" }))).toBe(false);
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

  it("never posts the broker's no-company refusal: a Slack member is told the channel is not connected (live beta 2026-12-07)", () => {
    const refused = new ServiceRequestError(`control plane call failed: ${NO_COMPANY_REFUSED}`, 403, "FORBIDDEN", NO_COMPANY_REFUSED);
    expect(abandonmentReport(refused)).toEqual({ event: "request.refused", fields: { errorName: "ServiceRequestError", status: 403, errorCode: "FORBIDDEN" }, text: NO_PROJECT_TEXT });
    // Even when the broker's sentence is only in the message.
    expect(abandonmentReport(new ServiceRequestError(NO_COMPANY_REFUSED, 403, "FORBIDDEN")).text).toBe(NO_PROJECT_TEXT);
    expect(NO_PROJECT_TEXT).not.toMatch(/company/i);
  });

  it("keeps the control plane's own message for its transient answers, and never posts any other error's message", () => {
    expect(abandonmentReport(new ServiceRequestError("call failed: RUNTIME_UNAVAILABLE", 503, "RUNTIME_UNAVAILABLE"))).toEqual({
      event: "request.abandoned", fields: { errorName: "ServiceRequestError" }, text: "call failed: RUNTIME_UNAVAILABLE" });
    expect(abandonmentReport(new Error("401 Incorrect API key provided: sk-proj-abc123"))).toEqual({ event: "request.abandoned", fields: { errorName: "Error" }, text: GENERIC_FAILURE_TEXT });
    expect(abandonmentReport("odd").text).toBe(GENERIC_FAILURE_TEXT);
    expect(abandonmentReport(new ServiceRequestError("x".repeat(600), 503, undefined)).text).toBe(`${"x".repeat(500)}…`);
  });
});
