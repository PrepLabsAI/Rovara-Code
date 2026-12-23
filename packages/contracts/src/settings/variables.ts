/** Broker variable names the install rows name that are not in core-engine-infra.ts: kept here so the rows file and broker-environment.ts can both import them (no cycle). */

/** DEC 254z-amend3: the variable the core reads the test services switch from, on a laptop and on AWS alike. */
export const TEST_SERVICES_SETTING_VARIABLE = "ROVARA_TEST_SERVICES";
/** DEC 254zm: the variable the hosted functions read the TestServiceImages setting from (aws/hosted-test-services.ts). */
export const TEST_SERVICE_IMAGES_SETTING_VARIABLE = "ROVARA_TEST_SERVICES_HOSTED_IMAGES";

/**
 * BV9 calibration (beta only): the secret the beta broker writes its short-lived calibration gateway token into, and the variable the broker reads that secret's ARN from. The ARN is the packed
 * setting `visionCalTokenSecret` (`vc`, row core.visionCalTokenSecret): infra/lib/vision-cal-secret.ts packs the secret's ARN in the beta release and an EMPTY value everywhere else, and an empty value is
 * "not served" for the broker's route (packages/broker/src/aws/vision-cal-token-route.ts).
 */
export const VISION_CAL_SECRET_NAME = "rovara/vision-cal/gateway-token";
export const VISION_CAL_TOKEN_SECRET_ARN_VARIABLE = "VISION_CAL_TOKEN_SECRET_ARN";
