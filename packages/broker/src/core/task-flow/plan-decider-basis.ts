// What makes a person a decider of a plan: the one type, kept in its own file so a reader of the task view can name it without importing the decider's code (which reads the store).
export type PlanDeciderBasis = "task-owner" | "project-maintainer" | "company-admin";
