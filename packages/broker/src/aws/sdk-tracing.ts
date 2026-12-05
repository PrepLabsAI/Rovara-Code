// BROKER-SDK-TRACING (owner approval 2026-12-04, beta first): the stack parameter BrokerSdkTracing ("true" or "false", default "false"; packed to the broker as ROVARA_BROKER_SDK_TRACING).
// While it is "true", the broker's DynamoDB and S3 clients are wrapped with X-Ray's AWS SDK v3 capture, so a trace shows each call's time as a subsegment of the invocation.
// While it is "false" (the default) nothing is loaded and nothing is wrapped: `traceAwsClient` hands the client back as it is, and aws-xray-sdk-core is never required (the entry's dynamic import is
// the only place it is named, so the bundle runs it only when the setting is true). broker-handler.ts calls `loadBrokerWithSdkTracing` before it loads broker.ts, which wraps its clients through `traceAwsClient`.
import { BROKER_SETTINGS } from "@agentx/contracts";
import { brokerSettingsFromEnvironment } from "./broker-environment.js";

/** The part of an AWS SDK v3 client that X-Ray's capture uses. */
export interface TraceableClient { middlewareStack: { remove: unknown; use: unknown }; config: unknown }
export type CaptureClient = <T extends TraceableClient>(client: T) => T;
/** The two things the broker takes from aws-xray-sdk-core. */
export interface XRayCapture { captureAWSv3Client: CaptureClient; setContextMissingStrategy: (strategy: "IGNORE_ERROR") => void }

let capture: CaptureClient | undefined;

/** The client, wrapped with X-Ray capture while tracing is on, and as it is otherwise (the default). A client is wrapped before anything is built from it (a document client shares its middleware). */
export function traceAwsClient<T extends TraceableClient>(client: T): T {
  return capture === undefined ? client : capture(client);
}

/** Whether the broker's setting asks for tracing: only the exact value "true" does. The variable wins where it is already set; otherwise the packed AGENTX_SETTINGS is read (broker.ts unpacks it later, as ever). */
export function sdkTracingRequested(env: Record<string, string | undefined>): boolean {
  const variable = BROKER_SETTINGS.brokerSdkTracing.variable;
  const direct = env[variable];
  if (direct !== undefined) return direct === "true";
  return brokerSettingsFromEnvironment(env).some(({ spec, value }) => spec.variable === variable && value === "true");
}

/** Wraps every client `traceAwsClient` is given from now on. A segment missing (initialisation, outside an invocation) is ignored, never logged as an error. */
export function enableSdkTracing(xray: XRayCapture): void {
  xray.setContextMissingStrategy("IGNORE_ERROR");
  capture = xray.captureAWSv3Client;
}

/** Back to the default: nothing wrapped (tests). */
export function disableSdkTracing(): void {
  capture = undefined;
}

/** Loads the broker, with tracing on first when the setting asks for it. The X-Ray library is imported only in that case. */
export async function loadBrokerWithSdkTracing<T>(env: Record<string, string | undefined>, loadBroker: () => Promise<T>, loadXRay: () => Promise<XRayCapture> = () => import("aws-xray-sdk-core") as unknown as Promise<XRayCapture>): Promise<T> {
  if (sdkTracingRequested(env)) enableSdkTracing(await loadXRay());
  return loadBroker();
}
