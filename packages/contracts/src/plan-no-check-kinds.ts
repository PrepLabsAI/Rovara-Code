// The kinds of "no check" a plan may give for a claim. A module of its own with no imports, so the plan card (plan-one-screen.ts, read by the browser) never reaches the plan document's Node-only graph.

/** Why a claim has no check: it is about how something looks (a person judges the before and after pictures), or another reason (the claim then reads Not proven). */
export const NO_CHECK_KINDS = ["appearance", "other", "hosted_auth"] as const;
