#!/usr/bin/env node
// The Rovara local AWS image build's own CDK entry point (infra/lib/local-aws-image-build.ts): deployed by hand into an account (beta, then production once the owner says go), never part of the production app.
//   LOCAL_AWS_IMAGE_STAGE=beta|production LOCAL_AWS_IMAGE_ACCOUNT_ID=... LOCAL_AWS_IMAGE_REGION=... \
//     npx cdk deploy --app 'node infra/dist/bin/local-aws-image-build.js' --profile <the account's profile>
import { App } from "aws-cdk-lib";
import { LocalAwsImageBuildStack, localAwsImageBuildPropsFromEnv } from "../lib/local-aws-image-build.js";

const app = new App();
const props = localAwsImageBuildPropsFromEnv(process.env);
new LocalAwsImageBuildStack(app, `Rovara${props.stage === "beta" ? "Beta" : "Production"}LocalAwsImageBuild`, { ...props, description: "Rovara local AWS: the CodeBuild project that builds the emulator image into this account's private ECR (started by hand)" });
app.synth();
