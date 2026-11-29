import { createLocalOwnerApprovers } from "../../packages/broker/src/ports/policy-defaults.js";
import { testOwnerPrincipal } from "./test-owner.js";

/** The owner's approvers: a proof is the owner's only when its token is a page session's (`owner-page:` here). */
export const approversOf = () => createLocalOwnerApprovers({ owner: testOwnerPrincipal(), verifySession: (token) => token.startsWith("owner-page:") });
