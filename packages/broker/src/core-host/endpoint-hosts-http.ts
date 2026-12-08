// AI-STORES V3-4 round 4: the host names of the customer's own AI addresses for one project (the project's own OpenAI-compatible address and the company's Coding AI address), read from the
// model gateway (`GET /v1/service/companies/<company>/projects/<project>/endpoint-hosts`, model-gateway/src/endpoint-hosts.ts), signed with the task key like the other gateway reads
// (offered-models-http.ts). The egress policy refuses these names to every sandbox of the project in every phase. Names only. Anything but a 200 whose body is a short list of plain
// host names, in time, is a failed read: it THROWS (fixed words), and the dispatcher then sends the invocation restricted with the base list only, never open without them.
import { OrgIdSchema } from "@agentx/contracts";
import { boundedText, signServiceToken, type OfferedModelsHttpInputs } from "./offered-models-http.js";

export const ENDPOINT_HOSTS_AUDIENCE = "rovara-model-gateway-endpoint-hosts";
export const ENDPOINT_HOSTS_READ_FAILED = "the project's own AI address hosts could not be read";
const BODY_MAX_BYTES = 8_192;
export const ENDPOINT_HOSTS_MAX = 8;
const HOSTS_MAX = ENDPOINT_HOSTS_MAX;
/** What a host name of the answer must look like (shared with the helper's answer shape). */
export const ENDPOINT_HOST_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
/** A project name as the gateway route carries it. */
export const ENDPOINT_PROJECT_NAME = /^[a-z][a-z0-9-]{0,62}$/u;
const failed = (): Error => new Error(ENDPOINT_HOSTS_READ_FAILED);

/** The reader for one company: the project's host names, or a throw. The company is checked before anything is signed or sent. */
export function endpointHostsReader(input: OfferedModelsHttpInputs, companyId: string): (project: string) => Promise<readonly string[]> {
  const checked = OrgIdSchema.safeParse(companyId);
  const origin = input.gatewayUrl.replace(/\/+$/u, "");
  return async (project) => {
    if (!checked.success || !ENDPOINT_PROJECT_NAME.test(project)) throw failed();
    const company: string = checked.data;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { controller.abort(); reject(failed()); }, input.timeoutMs ?? 3_000); });
    const read = async (): Promise<readonly string[]> => {
      const token = await signServiceToken(input, company, ENDPOINT_HOSTS_AUDIENCE);
      const response = await (input.fetch ?? fetch)(`${origin}/v1/service/companies/${company}/projects/${project}/endpoint-hosts`, {
        method: "GET", redirect: "error", signal: controller.signal, headers: { accept: "application/json", authorization: `Bearer ${token}` },
      });
      if (response.status !== 200) { await response.body?.cancel().catch(() => undefined); throw failed(); }
      const body = JSON.parse(await boundedText(response, BODY_MAX_BYTES)) as { hosts?: unknown } | null;
      const hosts = body?.hosts;
      if (!Array.isArray(hosts) || hosts.length > HOSTS_MAX || !hosts.every((host): host is string => typeof host === "string" && ENDPOINT_HOST_NAME.test(host))) throw failed();
      return hosts;
    };
    try { return await Promise.race([read(), deadline]); } catch { throw failed(); } finally { clearTimeout(timer); }
  };
}
