// BV9 calibration (the picture check's model calibration, 12-22): the ONE secret the beta broker writes a short-lived gateway task token into (packages/broker/src/aws/vision-cal-token-route.ts), created EMPTY by the beta stack so no
// manual AWS write is needed. BETA ONLY: where the release does not say `beta` (production, a self-hosted install, a template without the release context) NOTHING here is made: no secret, no grant, no variable, so the broker's route
// is not served there (tests/contract/vision-cal-token-infrastructure.test.ts).
//  - the secret is created with neither SecretString nor GenerateSecretString (CloudFormation documents that this makes an empty secret), so no template, parameter or log ever holds a value;
//  - the broker's role may `PutSecretValue` on it and on nothing else of the new grant: the statement is the SECRET'S OWN resource policy naming the broker's role (the broker's role policy has no room left, as for the
//    GitHub webhook slot, github-webhook.ts), and in a secret's own policy "*" is this secret. No IAM, KMS or role-trust statement changes, and nobody is given the GET of it here (the calibration reads it with the controller's own
//    beta credentials, through asm-exec, never as the broker);
//  - the broker is told the secret's ARN in one plain variable, which is also the switch that turns the route on.
import { aws_iam as iam, aws_secretsmanager as secretsmanager } from "aws-cdk-lib";
import type { aws_lambda as lambda } from "aws-cdk-lib";
import type { Construct } from "constructs";
import type { ReleaseEnvironmentName } from "./release-environment.js";

/** The secret's name (the broker's route names the same one; tests/contract keeps the two in step). */
export const VISION_CAL_SECRET_NAME = "rovara/vision-cal/gateway-token";
/** The broker's variable: the secret's ARN. Present only in the beta stack. */
export const VISION_CAL_SECRET_ARN_VARIABLE = "VISION_CAL_TOKEN_SECRET_ARN";

export function addVisionCalSecret(scope: Construct, props: { releaseEnvironment: ReleaseEnvironmentName | undefined; broker: lambda.Function }): void {
  if (props.releaseEnvironment !== "beta") return;
  const secret = new secretsmanager.CfnSecret(scope, "VisionCalGatewayTokenSecret", {
    name: VISION_CAL_SECRET_NAME,
    description: "Short-lived gateway task token for the picture-check calibration (beta test company only). Written by the beta broker, read by the controller; empty until the first mint.",
  });
  new secretsmanager.CfnResourcePolicy(scope, "VisionCalGatewayTokenSecretPolicy", {
    secretId: secret.ref,
    resourcePolicy: new iam.PolicyDocument({ statements: [new iam.PolicyStatement({
      sid: "BrokerWritesVisionCalToken",
      principals: [new iam.ArnPrincipal(props.broker.role!.roleArn)],
      actions: ["secretsmanager:PutSecretValue"],
      // In a secret's own policy, "*" is this secret.
      resources: ["*"],
    })] }),
  });
  props.broker.addEnvironment(VISION_CAL_SECRET_ARN_VARIABLE, secret.ref);
}
