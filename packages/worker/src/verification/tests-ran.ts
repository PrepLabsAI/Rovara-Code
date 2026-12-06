// The reading of a test command's output (does it show that tests ran?) lives in contracts (`tests-ran.ts` there), so the broker applies the same guard to a detected check in every later round and retry.
export { showsTestsRan } from "@agentx/contracts";
