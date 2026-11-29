// The install gateway's own TLS certificate, made by the same code the gateway stack runs as its custom resource (infra/lib/model-gateway.ts GATEWAY_TLS_CERT_CODE): a fresh
// certificate authority and a server certificate for one DNS name, signed by it. Its AWS clients (ACM, SSM) and the CloudFormation reply are fakes that only record what
// they are given, so a test can serve HTTPS with exactly the certificate an install's internal load balancer serves, and trust exactly the authority the broker hands out.
import * as nodeCrypto from "node:crypto";
import vm from "node:vm";
import { GATEWAY_TLS_CERT_CODE } from "../../infra/lib/model-gateway.js";

export interface GatewayTlsCertificate { ca: string; cert: string; key: string }

export async function mintGatewayTlsCertificate(dnsName: string): Promise<GatewayTlsCertificate> {
  let imported: { cert: string; key: string; chain: string } | undefined;
  let status: unknown;
  const fakeRequire = (id: string): unknown => {
    if (id === "node:crypto") return nodeCrypto;
    if (id === "node:https") {
      return {
        request: (_url: string, _opts: unknown, reply: (res: { resume(): void; on(event: string, fn: () => void): void }) => void) => ({
          on: () => undefined,
          end: (body: string) => { status = (JSON.parse(body) as { Status?: unknown }).Status; reply({ resume: () => undefined, on: (event, fn) => { if (event === "end") fn(); } }); },
        }),
      };
    }
    if (id === "@aws-sdk/client-acm") {
      return {
        ACMClient: class {
          async send(command: { input: { Certificate: Buffer; PrivateKey: Buffer; CertificateChain: Buffer } }) {
            imported = { cert: command.input.Certificate.toString("utf8"), key: command.input.PrivateKey.toString("utf8"), chain: command.input.CertificateChain.toString("utf8") };
            return { CertificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/11111111-2222-3333-4444-555555555555" };
          }
        },
        ImportCertificateCommand: class { constructor(readonly input: unknown) {} },
        DeleteCertificateCommand: class { constructor(readonly input: unknown) {} },
      };
    }
    if (id === "@aws-sdk/client-ssm") {
      return {
        SSMClient: class { async send() { return {}; } },
        PutParameterCommand: class { constructor(readonly input: unknown) {} },
        DeleteParameterCommand: class { constructor(readonly input: unknown) {} },
      };
    }
    throw new Error(`unexpected require: ${id}`);
  };
  const mod = { exports: {} as { handler?: (event: unknown) => Promise<void> } };
  vm.runInNewContext(GATEWAY_TLS_CERT_CODE, { require: fakeRequire, exports: mod.exports, module: mod, Buffer, Date, JSON, Promise, String });
  await mod.exports.handler!({
    RequestType: "Create", ResponseURL: "https://cfn.invalid/reply", StackId: "stack-1", RequestId: "req-1", LogicalResourceId: "GatewayTlsCert",
    ResourceProperties: { DnsName: dnsName, CaCertParameter: "/agentx/test/gateway/ca-cert" },
  });
  if (status !== "SUCCESS" || imported === undefined) throw new Error("the gateway's certificate code did not make a certificate");
  return { ca: imported.chain, cert: imported.cert, key: imported.key };
}
