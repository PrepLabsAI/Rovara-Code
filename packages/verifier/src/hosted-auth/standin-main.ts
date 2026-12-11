import { runStandInFromEnvironment } from "./standin-server.js";

// The stand-in image's entry point: `node /opt/agentx/packages/verifier/dist/hosted-auth/standin-main.js`. It serves until the host removes the container. Package-free.
const running = await runStandInFromEnvironment(process.env);
const stop = (): void => { void running.close().finally(() => process.exit(0)); };
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
