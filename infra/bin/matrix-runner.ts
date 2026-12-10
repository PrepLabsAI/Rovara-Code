#!/usr/bin/env node
// The beta matrix runner's own CDK entry point (infra/lib/matrix-runner.ts): deployed by hand into the BETA account, never part of the production app.
//   MATRIX_BETA_ACCOUNT_ID=... MATRIX_REGION=... (the other MATRIX_* names in infra/lib/matrix-runner.ts) \
//     npx cdk deploy --app 'node infra/dist/bin/matrix-runner.js' --profile rovara-beta
import { App } from "aws-cdk-lib";
import { MatrixRunnerStack, matrixRunnerPropsFromEnv } from "../lib/matrix-runner.js";

const app = new App();
new MatrixRunnerStack(app, "RovaraBetaMatrixRunner", { ...matrixRunnerPropsFromEnv(process.env), description: "Rovara beta task matrix: the CodeBuild project that scores real tasks on beta (beta account only)" });
app.synth();
