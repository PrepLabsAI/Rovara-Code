// F3 cut 1: the refusal codes moved to packages/code-api/src/errors.ts with no change. This pins every code and its status in order, as they were the day they moved: removing, reordering or changing
// the status of a code fails here, and a new code is appended to the list below in the same change (append-only: no code changes meaning). It also pins that every importer of the old place gets
// the very same values, and what a client reads of the envelope.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as contracts from "@agentx/contracts";
import * as codeApi from "@preplabsai/rovara-code-api";

const CODES_IN_ORDER: ReadonlyArray<readonly [string, number]> = [
  ["CONFIG_INVALID", 400], ["AUTH_REQUIRED", 401], ["CSRF_STALE", 403], ["REAUTH_REQUIRED", 403],
  ["FORBIDDEN", 403], ["NOT_FOUND", 404], ["PROJECT_REVISION_MISMATCH", 409], ["WORKSPACE_NOT_READY", 409],
  ["WORKSPACE_BUSY", 409], ["IDEMPOTENCY_CONFLICT", 409], ["RUNTIME_UNAVAILABLE", 503], ["SPENDING_APPROVAL_STALE", 409],
  ["TASK_STOP_ZERO", 409], ["TASK_STOP_REVIEW_TOO_LARGE", 409], ["TASK_STOP_CONFIG_MISSING", 409], ["TASK_STOP_CONFIG_INVALID", 409],
  ["TASK_STOP_APPROVAL_ABOVE_CEILING", 409], ["OPERATION_INTERRUPTED", 409], ["CONVERSATION_STATE_LOST", 409], ["CALLBACK_FORBIDDEN", 409],
  ["STALE_FENCE", 409], ["PROJECT_NOT_FOUND", 404], ["PROJECT_ACCESS_DENIED", 403], ["PROJECT_TASKS_DISABLED", 403],
  ["TASK_NOT_FOUND", 404], ["TASK_ACCESS_DENIED", 403], ["TASK_BUSY", 409], ["CHANNEL_REQUIRED", 409],
  ["WORKSPACE_LIMIT", 409], ["SLACK_UNAVAILABLE", 503], ["CHANNEL_AMBIGUOUS", 409], ["CONFIRMATION_UNAVAILABLE", 409],
  ["CONFIRMATION_DECLINED", 409], ["CONFIRMATION_EXPIRED", 409], ["CHANGE_STALE", 409], ["POLICY_STALE", 409],
  ["DRAFT_STALE", 409], ["ALREADY_IN_ORG", 409], ["INVITE_INVALID", 409], ["INVITE_ALREADY_ACCEPTED", 409],
  ["INVITE_ALREADY_REVOKED", 409], ["INVITE_EXPIRED", 409], ["INVITE_WRONG_EMAIL", 409], ["SLACK_TEAM_TAKEN", 409],
  ["REMOVED_FROM_ORG", 403], ["LAST_OWNER", 409], ["SUCCESSOR_INVALID", 409], ["MEMBER_ALREADY_REMOVED", 409],
  ["SLACK_TEAM_NOT_BOUND", 403], ["SLACK_ACCOUNT_NOT_LINKED", 403], ["MODEL_PROXY_UNAVAILABLE", 503], ["BUDGET_EXCEEDED", 402],
  ["ORG_BUDGET_EXCEEDED", 402], ["TRIAL_LOCKED", 403], ["TRIAL_GITHUB_USED", 409], ["MACHINE_TIME_EXCEEDED", 402],
  ["AGENT_REVISION_CONFLICT", 409], ["AGENT_UNAVAILABLE", 409], ["AGENT_NOT_ON_PROJECT", 403], ["AGENT_TOOL_NOT_GRANTED", 403],
  ["MODEL_NOT_ALLOWED", 403], ["WORKFLOW_MODE_UNMAPPED", 409], ["PROJECT_BUDGET_EXCEEDED", 402], ["AGENT_BUDGET_EXCEEDED", 402],
  ["AGENT_BUDGET_REQUIRED", 409], ["TEST_ALLOWANCE_USED", 402], ["APPROVAL_CLOSED", 409], ["AUDIT_RANGE_INVALID", 400],
  ["AUDIT_REASON_REQUIRED", 400], ["AUDIT_UNAVAILABLE", 503], ["AUDIT_FILTER_TOO_WIDE", 400], ["PROJECT_NAME_TAKEN", 409],
  ["PROJECT_ARCHIVED", 409], ["GITHUB_NOT_CONNECTED", 403], ["GITHUB_INSTALLATION_TAKEN", 409], ["TOO_MANY_REQUESTS", 429],
  ["CHAIN_REVISION_CONFLICT", 409], ["CHAIN_UNAVAILABLE", 409], ["CHAIN_BUDGET_REQUIRED", 409], ["CHAIN_BUDGET_EXCEEDED", 402],
  ["CHAIN_RUN_CLOSED", 409], ["SESSION_LEVEL_REQUIRED", 403], ["SESSION_ENDED", 409], ["SESSION_REVISION_CONFLICT", 409],
  ["SESSION_ON_MAC", 409], ["LOCAL_AGENT_NOT_ALLOWED", 403], ["INTENT_NOT_WAITING", 409], ["MERGE_NOT_READY", 409],
  ["TRASH_EXPIRED", 410], ["PROCESS_UNAVAILABLE", 400], ["PLAYBOOK_STALE", 409], ["PROCESS_SELF_CONFIRM", 403],
  ["PROCESS_IN_USE", 409], ["LEARNING_LAYER_BUSY", 409], ["LEARNING_RULES_FULL", 409], ["LEARNING_SOURCES_GONE", 409],
  ["LEARNING_SETTINGS_CHANGED", 409], ["LEARNING_SUGGESTIONS_OFF", 409], ["LEARNING_OFF", 404], ["LEARNING_LOCKED", 404],
  ["LESSONS_SWITCHED_OFF", 404], ["LESSON_BUSY", 409], ["NOT_AVAILABLE_HERE", 404], ["GITHUB_IN_USE", 409],
  ["SLACK_WORKSPACE_TAKEN", 409], ["SLACK_COMPANY_HAS_WORKSPACE", 409], ["SLACK_NOT_CONNECTED", 409], ["SLACK_CHANNEL_TAKEN", 409],
  ["SLACK_CHANNEL_REFUSED", 409], ["LINEAR_WORKSPACE_TAKEN", 409], ["LINEAR_NOT_CONNECTED", 409], ["GITHUB_ACCOUNT_TAKEN", 409],
  ["GITHUB_ACCOUNT_LINK_EXISTS", 409], ["LINK_START_AGAIN", 403], ["EXTERNAL_ACCOUNT_TAKEN", 409], ["EXTERNAL_ACCOUNT_OTHER_WORKSPACE", 409],
  ["EXTERNAL_ACCOUNT_LINK_EXISTS", 409], ["COMMITTED_REFRESH_NEEDED", 409],
  ["TASK_ACTION_NOT_OFFERED", 409], ["TASK_ACTION_STALE", 409], ["TASK_ACTION_NEEDS_INPUT", 400], ["TASK_ACTION_NEEDS_WEB", 403],
  ["LINEAR_TEAM_TAKEN", 409],
  // RD-2.0 (Code API 1.5).
  ["ROUTE_NOT_SERVED", 404],
  // RD-2.0 read rule (Code API 1.5).
  ["TASK_PART_NOT_SHOWN", 403],
  // ENVREC (Code API 1.7).
  ["ENVIRONMENT_UNREADABLE", 409],
  // Shared Slack channel.
  ["SLACK_CHANNEL_SHARED_CONFIRM", 409],
  // Project lifecycle, not on the engine (Code API 1.23).
  ["PROJECT_NOT_ON_ENGINE", 503],
];

describe("the Code API's refusal codes (moved from contracts, no change)", () => {
  it("lists every code in its order, with the status it has always had", () => {
    expect(codeApi.AgentXErrorCodeSchema.options).toEqual(CODES_IN_ORDER.map(([code]) => code));
    expect(codeApi.AgentXErrorCodeSchema.options.map((code) => [code, codeApi.errorStatus(code)])).toEqual(CODES_IN_ORDER);
  });

  it("is the same enum, schema and values through @agentx/contracts (one source, re-exported)", () => {
    expect(contracts.AgentXErrorCodeSchema).toBe(codeApi.AgentXErrorCodeSchema);
    expect(contracts.errorStatus).toBe(codeApi.errorStatus);
    expect(contracts.AgentXError).toBe(codeApi.AgentXError);
    expect(contracts.agentXError).toBe(codeApi.agentXError);
    expect(contracts.ON_THE_WEBSITE_MESSAGE).toBe(codeApi.ON_THE_WEBSITE_MESSAGE);
    expect(contracts.DEVELOPER_API_VERSION).toBe(codeApi.CODE_API_VERSION);
    expect(contracts.CLIENT_SCOPES).toBe(codeApi.CLIENT_SCOPES);
  });

  it("keeps the code list's JSON schema as it was", () => {
    expect(z.toJSONSchema(codeApi.AgentXErrorCodeSchema)).toEqual({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "string", enum: CODES_IN_ORDER.map(([code]) => code) });
  });

  it("builds an error the way it always did", () => {
    const error = codeApi.agentXError("FORBIDDEN", "No.");
    expect(error).toBeInstanceOf(codeApi.AgentXError);
    expect([error.name, error.code, error.statusCode, error.message]).toEqual(["AgentXError", "FORBIDDEN", 403, "FORBIDDEN: No."]);
    expect(error.detail).toEqual({});
    expect(codeApi.agentXError("TASK_ACTION_STALE", "Old.", { reason: "stale", writes: "none" }).detail).toEqual({ reason: "stale", writes: "none" });
  });
});

describe("what a client reads of a refusal", () => {
  it("reads a code it does not know as a value, and narrows it with isKnownCode", () => {
    const answer = codeApi.ErrorEnvelopeSchema.parse({ error: { code: "A_CODE_FROM_A_NEWER_CODE", message: "x", extra: 1 } });
    expect(answer.error.code).toBe("A_CODE_FROM_A_NEWER_CODE");
    expect(codeApi.isKnownCode(answer.error.code)).toBe(false);
    expect(codeApi.isKnownCode("FORBIDDEN")).toBe(true);
  });

  it("reads reason and writes when sent, and reads their absence (an older Code sends neither)", () => {
    expect(codeApi.ErrorEnvelopeSchema.parse({ error: { code: "FORBIDDEN", message: "x" } }).error.writes).toBeUndefined();
    expect(codeApi.ErrorEnvelopeSchema.parse({ error: { code: "FORBIDDEN", message: "x", reason: "why", writes: "none" } }).error).toEqual({ code: "FORBIDDEN", message: "x", reason: "why", writes: "none" });
    expect(codeApi.ErrorEnvelopeSchema.safeParse({ error: { code: "FORBIDDEN", message: "x", writes: "sometimes" } }).success).toBe(false);
    expect(codeApi.ErrorWritesSchema.options).toEqual(["none", "maybe", "done"]);
  });
});

describe("M1 ERRORS: the reasons a refusal can carry, and the one builder of its body", () => {
  it("lists every reason in order; the task actions' reasons stay the first of them (append-only)", () => {
    expect(codeApi.TASK_ACTION_REFUSAL_REASONS).toEqual(["not_linked", "not_found", "not_yours", "not_offered", "stale", "busy", "over_limit", "needs_web", "needs_input", "closed", "unavailable"]);
    expect(codeApi.GENERAL_ERROR_REASONS).toEqual([
      "own_membership", "owner_only", "not_admin", "handover_in_progress", "no_pending_handover", "too_much_work",
      "no_such_session", "security_accept_on_page",
      "same_model", "second_person_required", "model_not_offered", "models_unavailable",
      "route_not_served",
      "unknown_action", "link_action",
    ]);
    expect(codeApi.ERROR_REASONS).toEqual([...codeApi.TASK_ACTION_REFUSAL_REASONS, ...codeApi.GENERAL_ERROR_REASONS]);
    expect(new Set(codeApi.ERROR_REASONS).size).toBe(codeApi.ERROR_REASONS.length);
    expect(codeApi.isKnownReason("owner_only")).toBe(true);
    expect(codeApi.isKnownReason("stale")).toBe(true);
    expect(codeApi.isKnownReason("a_reason_from_a_newer_code")).toBe(false);
    expect([codeApi.isTaskActionRefusalReason("stale"), codeApi.isTaskActionRefusalReason("owner_only"), codeApi.isTaskActionRefusalReason(undefined)]).toEqual([true, false, false]);
  });

  it("every reason keeps the format the Cloud UI accepts (it drops anything else)", () => {
    for (const reason of codeApi.ERROR_REASONS) expect(reason, reason).toMatch(/^[a-z][a-z_]{1,40}$/u);
  });

  it("an error carries a general reason, not only a task action's", () => {
    expect(codeApi.agentXError("FORBIDDEN", "No.", { reason: "own_membership", writes: "none" }).detail).toEqual({ reason: "own_membership", writes: "none" });
  });

  it("errorBody builds { code, message, reason?, writes? } from an AgentXError, without the CODE: prefix", () => {
    expect(codeApi.errorBody(codeApi.agentXError("FORBIDDEN", "No."))).toEqual({ error: { code: "FORBIDDEN", message: "No." } });
    expect(codeApi.errorBody(codeApi.agentXError("FORBIDDEN", "No.", { reason: "owner_only" }))).toEqual({ error: { code: "FORBIDDEN", message: "No.", reason: "owner_only" } });
    expect(codeApi.errorBody(codeApi.agentXError("TASK_ACTION_STALE", "Old.", { reason: "stale", writes: "none" }))).toEqual({ error: { code: "TASK_ACTION_STALE", message: "Old.", reason: "stale", writes: "none" } });
    expect(codeApi.errorMessageOf(codeApi.agentXError("FORBIDDEN", "No."))).toBe("No.");
  });

  it("errorBody builds the same envelope from a plain code and message (a refusal that is not an AgentXError)", () => {
    expect(codeApi.errorBody({ code: "UNAUTHENTICATED", message: "Sign in again." })).toEqual({ error: { code: "UNAUTHENTICATED", message: "Sign in again." } });
    expect(codeApi.errorBody({ code: "FORBIDDEN", message: "No.", reason: "not_admin", writes: "none" })).toEqual({ error: { code: "FORBIDDEN", message: "No.", reason: "not_admin", writes: "none" } });
  });

  it("what errorBody builds is what a client reads (the envelope schema accepts it, reason and writes included)", () => {
    const body = codeApi.errorBody(codeApi.agentXError("FORBIDDEN", "No.", { reason: "owner_only", writes: "none" }));
    expect(codeApi.ErrorEnvelopeSchema.parse(body)).toEqual(body);
  });

  it("errorBody reads anything shaped like an AgentXError (not only an instance): prefix stripped, reason and writes kept", () => {
    const shaped = { code: "FORBIDDEN", message: "FORBIDDEN: No.", statusCode: 403, detail: { reason: "owner_only", writes: "none" } };
    expect(codeApi.errorBody(shaped)).toEqual({ error: { code: "FORBIDDEN", message: "No.", reason: "owner_only", writes: "none" } });
    expect(codeApi.errorBody({ code: "FORBIDDEN", message: "FORBIDDEN: No.", statusCode: 403 })).toEqual({ error: { code: "FORBIDDEN", message: "No." } });
  });

  it("an unmatched route keeps the wire code NOT_FOUND and its old words and adds reason route_not_served (today's Cloud reads the old pair)", () => {
    const error = codeApi.routeNotServed();
    expect([error.code, error.statusCode, codeApi.errorBody(error)]).toEqual(["NOT_FOUND", 404, { error: { code: "NOT_FOUND", message: "route not found", reason: "route_not_served" } }]);
    expect(codeApi.errorBody(codeApi.routeNotServed("not found")).error.message).toBe("not found");
  });

});
