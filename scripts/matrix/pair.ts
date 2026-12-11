// The release candidate is a PAIR: the Code commit live on beta and the Cloud tag live on beta together (research-testing 3.3). The driver reads it at the start, pins it, reads it again at the end and refuses to finish if it moved,
// so a record always names the exact pair it measured. Both reads are AWS reads in the beta account (an SSM parameter and a stack output); a person can instead pass the pair with --code-sha and --cloud-sha.
import type { Exec } from "./oracle.js";

export interface Pair { codeSha: string; cloudSha: string }
export interface PairReader { read(): Promise<Pair> }

/** The first 40-character commit id in a value (a bare id, or an id inside a small JSON document the pipeline wrote). */
export function shaFrom(value: string | undefined): string | undefined {
  return value === undefined ? undefined : /\b[0-9a-f]{40}\b/u.exec(value)?.[0];
}

export const samePair = (a: Pair, b: Pair): boolean => a.codeSha === b.codeSha && a.cloudSha === b.cloudSha;

export interface PairSource { codeShaParameter: string; cloudStackName: string; cloudOutputKey: string; region?: string | undefined }

/** Reads the pair from the beta account with the ambient AWS credentials (CodeBuild's role there; a profile on a person's machine), through the AWS CLI. Read-only: ssm get-parameter and cloudformation describe-stacks. */
export function awsPairReader(source: PairSource, exec: Exec, env: Readonly<Record<string, string | undefined>> = {}): PairReader {
  const aws: Record<string, string> = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[0].startsWith("AWS_") && entry[1] !== undefined));
  const region = source.region === undefined ? [] : ["--region", source.region];
  const text = async (args: readonly string[]): Promise<string | undefined> => {
    const result = await exec("aws", [...args, ...region, "--output", "text"], { timeoutMs: 60_000, env: aws });
    return result.code === 0 ? result.stdout.trim() : undefined;
  };
  return {
    async read(): Promise<Pair> {
      const parameter = await text(["ssm", "get-parameter", "--name", source.codeShaParameter, "--query", "Parameter.Value"]);
      const output = await text(["cloudformation", "describe-stacks", "--stack-name", source.cloudStackName, "--query", `Stacks[0].Outputs[?OutputKey==\`${source.cloudOutputKey}\`].OutputValue | [0]`]);
      const codeSha = shaFrom(parameter);
      const cloudSha = shaFrom(output);
      if (codeSha === undefined || cloudSha === undefined) throw new Error("could not read the beta pair: the code commit or the cloud commit is not a 40-character commit id");
      return { codeSha, cloudSha };
    },
  };
}
