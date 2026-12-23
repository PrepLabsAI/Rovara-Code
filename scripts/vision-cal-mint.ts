// BV9 calibration, the key step. The work is in packages/broker/src/aws/vision-cal-mint.ts (read its header: what it mints, what it refuses, why the gateway needs no live operation); this is only the command line.
//
// Usage (the owner runs it under the beta profile; the secret must already exist):
//   AWS_PROFILE=rovara-beta DEVELOPER_TOKEN_KEY_ARN=<beta task key arn> DEVELOPER_TOKEN_ISSUER=<beta install issuer> ROVARA_CORE_MODEL_GATEWAY_URL=<beta gateway origin> \
//     npx tsx scripts/vision-cal-mint.ts --company <the beta test company id>
// It prints one line: `written, expires at <time>`. Nothing else leaves it, on success or on failure.
import { main } from "../packages/broker/src/aws/vision-cal-mint.js";

process.exitCode = await main(process.argv.slice(2), process.env);
