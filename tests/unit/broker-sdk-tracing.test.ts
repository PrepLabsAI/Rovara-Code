// BROKER-SDK-TRACING: with the setting "false" (the default) nothing is loaded or wrapped; with "true" the broker's DynamoDB and S3 clients carry X-Ray capture, and a call becomes a subsegment.
import { afterEach, describe, expect, it, vi } from "vitest";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { S3Client } from "@aws-sdk/client-s3";
import * as XRay from "aws-xray-sdk-core";
import { BROKER_SETTINGS_VARIABLE } from "@agentx/contracts";
import { createBrokerLambdaHandler } from "../../packages/broker/src/aws/broker-handler.js";
import { disableSdkTracing, enableSdkTracing, loadBrokerWithSdkTracing, sdkTracingRequested, traceAwsClient, type XRayCapture } from "../../packages/broker/src/aws/sdk-tracing.js";

afterEach(disableSdkTracing);

const fakeXRay = (): XRayCapture & { captured: unknown[] } => {
  const captured: unknown[] = [];
  return { captured, setContextMissingStrategy: vi.fn(), captureAWSv3Client: ((client: unknown) => { captured.push(client); return client; }) as XRayCapture["captureAWSv3Client"] };
};
const loaded = async () => ({ handler: async () => "served" });
const CREDENTIALS = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "secretsecretsecretsecretsecretsecret0000" };

describe("sdkTracingRequested", () => {
  it("is false by default: no setting, and the setting false, packed or not", () => {
    expect(sdkTracingRequested({})).toBe(false);
    expect(sdkTracingRequested({ [BROKER_SETTINGS_VARIABLE]: "bt=false" })).toBe(false);
    expect(sdkTracingRequested({ [BROKER_SETTINGS_VARIABLE]: "pu=,bt=false,ly=legacy" })).toBe(false);
    expect(sdkTracingRequested({ ROVARA_BROKER_SDK_TRACING: "false" })).toBe(false);
  });
  it("is true only for the exact value true, packed or in the variable (the variable wins)", () => {
    expect(sdkTracingRequested({ [BROKER_SETTINGS_VARIABLE]: "bt=true" })).toBe(true);
    expect(sdkTracingRequested({ [BROKER_SETTINGS_VARIABLE]: "pu=,bt=true,ly=legacy" })).toBe(true);
    expect(sdkTracingRequested({ ROVARA_BROKER_SDK_TRACING: "true" })).toBe(true);
    expect(sdkTracingRequested({ ROVARA_BROKER_SDK_TRACING: "false", [BROKER_SETTINGS_VARIABLE]: "bt=true" })).toBe(false);
    expect(sdkTracingRequested({ [BROKER_SETTINGS_VARIABLE]: "bt=TRUE" })).toBe(false);
    expect(sdkTracingRequested({ [BROKER_SETTINGS_VARIABLE]: "bt=1" })).toBe(false);
  });
});

describe("loadBrokerWithSdkTracing", () => {
  it("false: loads the broker as it is, never loads X-Ray and wraps nothing (zero overhead)", async () => {
    const loadXRay = vi.fn(async () => fakeXRay());
    const loadBroker = vi.fn(loaded);
    expect(await loadBrokerWithSdkTracing({ [BROKER_SETTINGS_VARIABLE]: "bt=false" }, loadBroker, loadXRay)).toHaveProperty("handler");
    expect(loadBroker).toHaveBeenCalledTimes(1);
    expect(loadXRay).not.toHaveBeenCalled();
    const client = new DynamoDBClient({ region: "us-west-2" });
    expect(traceAwsClient(client)).toBe(client);
    expect(client.middlewareStack.identify().some((entry) => entry.includes("XRaySDKInstrumentation"))).toBe(false);
  });

  it("true: loads X-Ray once, before the broker, and wraps every client given afterwards (a missing segment is ignored)", async () => {
    const xray = fakeXRay();
    const order: string[] = [];
    const loadXRay = vi.fn(async () => { order.push("xray"); return xray; });
    await loadBrokerWithSdkTracing({ [BROKER_SETTINGS_VARIABLE]: "bt=true" }, async () => { order.push("broker"); return loaded(); }, loadXRay);
    expect(order).toEqual(["xray", "broker"]);
    expect(xray.setContextMissingStrategy).toHaveBeenCalledWith("IGNORE_ERROR");
    const dynamo = new DynamoDBClient({ region: "us-west-2" });
    const s3 = new S3Client({ region: "us-west-2" });
    expect(traceAwsClient(dynamo)).toBe(dynamo);
    expect(traceAwsClient(s3)).toBe(s3);
    expect(xray.captured).toEqual([dynamo, s3]);
  });

  it("a failed X-Ray load stops the broker's load (the setting asked for it); nothing is wrapped", async () => {
    const loadBroker = vi.fn(loaded);
    await expect(loadBrokerWithSdkTracing({ ROVARA_BROKER_SDK_TRACING: "true" }, loadBroker, async () => { throw new Error("no xray"); })).rejects.toThrow("no xray");
    expect(loadBroker).not.toHaveBeenCalled();
    const client = new DynamoDBClient({ region: "us-west-2" });
    expect(traceAwsClient(client)).toBe(client);
  });

  it("the broker's entry gives its loader the environment, so the setting is read from what the function was given", async () => {
    const seen: Array<Record<string, string | undefined>> = [];
    const environment = { AGENTX_ENV: "staging" };
    const handler = createBrokerLambdaHandler({ environment, readParameter: async () => { throw new Error("nothing is read where no parameter is named"); }, loadBroker: async (given) => { seen.push(given); return { handler: async () => "served" }; } });
    expect(await handler({}, {})).toBe("served");
    expect(seen).toEqual([environment]);
    expect(seen[0]).toBe(environment);
  });
});

describe("with the real X-Ray library", () => {
  /** A DynamoDB client whose requests never leave the process. */
  const offlineDynamo = () => new DynamoDBClient({
    region: "us-west-2", credentials: CREDENTIALS,
    requestHandler: { handle: async () => ({ response: { statusCode: 200, headers: { "content-type": "application/x-amz-json-1.0", "x-amzn-requestid": "req-1" }, body: Buffer.from("{}") } }), destroy: () => undefined } as never,
  });
  const run = async (client: DynamoDBClient): Promise<XRay.Segment> => {
    const segment = new XRay.Segment("broker-test");
    await XRay.getNamespace().runAndReturn(async () => {
      XRay.setSegment(segment);
      await DynamoDBDocumentClient.from(client).send(new GetCommand({ TableName: "state", Key: { pk: "a", sk: "b" } }));
    });
    return segment;
  };

  it("true: a document-client read through the wrapped DynamoDB client is one DynamoDB subsegment", async () => {
    enableSdkTracing(XRay as unknown as XRayCapture);
    const segment = await run(traceAwsClient(offlineDynamo()));
    expect(segment.subsegments?.map((sub) => (sub as { name: string }).name)).toEqual(["DynamoDB"]);
  });

  it("false: the same read records nothing", async () => {
    const segment = await run(traceAwsClient(offlineDynamo()));
    expect(segment.subsegments ?? []).toEqual([]);
  });
});
