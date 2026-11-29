// Java detector: Maven (pom.xml, mvnw) and Gradle (build.gradle[.kts], settings.gradle[.kts], gradlew). Generic: nothing here is specific to one customer or one build host.
// Commands prefer the project's own wrapper (only when its properties file is there too, or the wrapper cannot run). Report and coverage locations come from the build's own configuration (cited with file and line)
// or from the tool's default (cited as `detector:java`); JaCoCo coverage is proposed only when the build writes the XML report. Only the top-level build files are read, so a plugin applied only inside a module is not
// seen. A multi-module build gets root-level commands and a module list but no single report path (each module writes its own). Maven and Gradle together at the top is a question, not a guess.
// No per-test selection is proposed: both tools take one pattern per flag, which the `{tests}` template (one place, separate arguments) cannot express safely, and Rovara never rewrites the customer's command.
import { awsClientCandidate, candidate, gcpClientFamily, isOwnedElsewhere, mergeCandidates, normalizeAwsService, scanDrivers, type DriverRule } from "./dependency-candidates.js";
import { detectJavaBuild } from "@agentx/environment";
import { type DependencyCandidate, type Detector, type DetectorContext, blocksBetween, lineOf } from "./types.js";

// ---- dependencies (test services D4 manifests, D5 code)

const JAVA_ARTIFACTS: ReadonlyArray<[RegExp, string]> = [
  [/^org\.postgresql:postgresql$/u, "postgres"],
  [/^(?:mysql:mysql-connector-java|com\.mysql:mysql-connector-j)$/u, "mysql"],
  [/^org\.mariadb\.jdbc:/u, "mariadb"],
  [/^(?:redis\.clients:jedis|io\.lettuce:lettuce-core|org\.redisson:[a-z-]+|org\.springframework\.boot:spring-boot-starter-data-redis(?:-reactive)?)$/u, "redis"],
  [/^(?:org\.mongodb:[a-z-]+|org\.springframework\.boot:spring-boot-starter-data-mongodb(?:-reactive)?)$/u, "mongodb"],
  [/^(?:org\.apache\.kafka:kafka-clients|org\.springframework\.kafka:spring-kafka)$/u, "kafka"],
  [/^(?:com\.rabbitmq:amqp-client|org\.springframework\.amqp:[a-z-]+|org\.springframework\.boot:spring-boot-starter-amqp)$/u, "rabbitmq"],
  [/^(?:co\.elastic\.clients:[a-z-]+|org\.elasticsearch\.client:[a-z-]+|org\.springframework\.boot:spring-boot-starter-data-elasticsearch)$/u, "elasticsearch"],
  [/^org\.opensearch\.client:[a-z-]+$/u, "opensearch"],
];
/** `software.amazon.awssdk:<artifact>` artifacts that are not a service client. */
const AWS_SDK_NON_SERVICE = new Set(["sdk-core", "aws-core", "bom", "auth", "regions", "apache-client", "url-connection-client", "netty-nio-client", "utils", "http-client-spi", "protocol-core", "aws-sdk-java", "arns", "profiles", "annotations", "metrics-spi", "crt-core", "sts-credentials", "imds", "json-utils", "third-party-jackson-core", "retries", "retries-spi", "checksums", "checksums-spi", "endpoints-spi", "identity-spi", "http-auth", "http-auth-spi", "http-auth-aws", "aws-json-protocol", "aws-query-protocol", "aws-xml-protocol", "aws-cbor-protocol", "codegen", "ssooidc"]);
const AWS_V1_NON_SERVICE = new Set(["core", "bom", "osgi", "bundle", "test-utils", "swf-libraries", "java-sdk"]);
const AWS_SDK_SUFFIX = /-(?:enhanced|transfer-manager|crt)$/u;

function javaArtifactFamily(key: string): string | undefined {
  for (const [pattern, family] of JAVA_ARTIFACTS) if (pattern.test(key)) return family;
  // The GCP pack: `com.google.cloud:google-cloud-pubsub`, `...-storage`, `...-spanner`, ...
  const google = /^com\.google\.cloud:google-cloud-([a-z0-9-]+)$/u.exec(key)?.[1];
  if (google !== undefined && gcpClientFamily(google) !== undefined) return gcpClientFamily(google);
  const v2 = /^software\.amazon\.awssdk:([a-z0-9-]+)$/u.exec(key)?.[1];
  const v1 = /^com\.amazonaws:aws-java-sdk-([a-z0-9-]+)$/u.exec(key)?.[1];
  const raw = (v2 ?? v1)?.replace(AWS_SDK_SUFFIX, "");
  if (raw === undefined || (v2 !== undefined && AWS_SDK_NON_SERVICE.has(raw)) || (v1 !== undefined && AWS_V1_NON_SERVICE.has(raw))) return undefined;
  const id = normalizeAwsService(raw, "java");
  return id === undefined || isOwnedElsewhere(`aws:${id}`) ? undefined : `aws:${id}`;
}

/** Candidates for the drivers and AWS SDK modules the Maven and Gradle build files list (every build file, not only the top one). Strength `mentioned`. */
export async function javaManifestCandidates(repo: DetectorContext["repo"]): Promise<DependencyCandidate[]> {
  const found: DependencyCandidate[] = [];
  for (const path of repo.paths.filter((candidatePath) => /(?:^|\/)(?:pom\.xml|build\.gradle|build\.gradle\.kts)$/u.test(candidatePath)).slice(0, 30)) {
    const text = await repo.read(path);
    if (text === undefined) continue;
    if (path.endsWith("pom.xml")) {
      for (const block of blocksBetween(text, "<dependency>", "</dependency>")) {
        const group = /<groupId>[ \t\r\n]{0,200}([^<\s]+)[ \t\r\n]{0,200}<\/groupId>/u.exec(block.text)?.[1];
        const artifact = /<artifactId>[ \t\r\n]{0,200}([^<\s]+)[ \t\r\n]{0,200}<\/artifactId>/u.exec(block.text)?.[1];
        const family = group === undefined || artifact === undefined ? undefined : javaArtifactFamily(`${group}:${artifact}`);
        if (family !== undefined) found.push(candidate(family, "mentioned", { path, line: lineOf(text, block.index) }, { seenBy: ["driver"] }));
      }
    } else {
      for (const match of text.matchAll(/["']([A-Za-z0-9_.-]+):([A-Za-z0-9_.-]+)(?::[^"']*)?["']/gu)) {
        const family = javaArtifactFamily(`${match[1]!}:${match[2]!}`);
        if (family !== undefined) found.push(candidate(family, "mentioned", { path, line: lineOf(text, match.index) }, { seenBy: ["driver"] }));
      }
    }
  }
  return mergeCandidates(found);
}

export const JAVA_DRIVERS: readonly DriverRule[] = [
  { family: "postgres", uses: /^[ \t]*import\s{1,40}org\.postgresql\./mu, call: /DriverManager\.getConnection\s{0,120}\(|\.setUrl\s{0,120}\(|\.jdbcUrl\s{0,120}\(|\.setServerNames?\s{0,120}\(/u },
  { family: "mysql", uses: /^[ \t]*import\s{1,40}com\.mysql\./mu, call: /DriverManager\.getConnection\s{0,120}\(|\.setUrl\s{0,120}\(|\.jdbcUrl\s{0,120}\(/u },
  { family: "redis", uses: /^[ \t]*import\s{1,40}(?:redis\.clients\.jedis|io\.lettuce|org\.redisson)\./mu, call: /new\s{1,40}Jedis(?:Pool)?\s{0,120}\(|RedisClient\.create\s{0,120}\(|\.setAddress\s{0,120}\(/u },
  { family: "mongodb", uses: /^[ \t]*import\s{1,40}com\.mongodb\./mu, call: /MongoClients\.create\s{0,120}\(|new\s{1,40}MongoClient\s{0,120}\(|new\s{1,40}ConnectionString\s{0,120}\(/u },
  { family: "kafka", uses: /^[ \t]*import\s{1,40}org\.apache\.kafka\./mu, call: /\.put\s{0,120}\(\s{0,120}["']bootstrap\.servers["']|BOOTSTRAP_SERVERS_CONFIG\s{0,40},/u },
  { family: "rabbitmq", uses: /^[ \t]*import\s{1,40}com\.rabbitmq\./mu, call: /\.setHost\s{0,120}\(|\.setUri\s{0,120}\(/u },
  { family: "elasticsearch", uses: /^[ \t]*import\s{1,40}(?:org\.elasticsearch|co\.elastic)\./mu, call: /RestClient\.builder\s{0,120}\(|new\s{1,40}HttpHost\s{0,120}\(/u },
  // The GCP pack (L4-E8). A builder given a string endpoint (`setEndpoint("...")`, `setHost(...)`) is flagged.
  { family: "pubsub", uses: /^[ \t]*import\s{1,40}com\.google\.cloud\.pubsub\./mu, call: /\.setEndpoint\s{0,120}\(|\.setChannelProvider\s{0,120}\(/u },
  { family: "firestore", uses: /^[ \t]*import\s{1,40}com\.google\.cloud\.firestore\./mu, call: /\.setEmulatorHost\s{0,120}\(|\.setHost\s{0,120}\(/u },
  { family: "datastore", uses: /^[ \t]*import\s{1,40}com\.google\.cloud\.datastore\./mu, call: /\.setHost\s{0,120}\(/u },
  { family: "bigtable", uses: /^[ \t]*import\s{1,40}com\.google\.cloud\.bigtable\./mu, call: /\.setEndpoint\s{0,120}\(|\.setEmulatorHost\s{0,120}\(/u },
  { family: "spanner", uses: /^[ \t]*import\s{1,40}com\.google\.cloud\.spanner\./mu, call: /\.setEmulatorHost\s{0,120}\(|\.setHost\s{0,120}\(/u },
  { family: "gcs", uses: /^[ \t]*import\s{1,40}com\.google\.cloud\.storage\./mu, call: /\.setHost\s{0,120}\(/u },
  { family: "bigquery", uses: /^[ \t]*import\s{1,40}com\.google\.cloud\.bigquery\./mu, call: /\.setHost\s{0,120}\(/u },
];

/** AWS SDK clients (v2 `S3Client.builder()`, v1 imports) and drivers a Java or Kotlin file uses (test services D5). An `endpointOverride` / endpoint configuration written as a string is flagged. */
export function javaCodeCandidates(path: string, text: string): DependencyCandidate[] {
  const found = scanDrivers(path, text, JAVA_DRIVERS);
  const builders = [...text.matchAll(/\b([A-Za-z0-9]+?)(?:Async)?Client\.builder\s{0,120}\(\s{0,120}\)([\s\S]{0,800}?)\.build\s{0,120}\(/gu)].map((match) => ({ name: match[1]!.toLowerCase(), explicit: /endpointOverride\s{0,120}\(\s{0,120}URI\.create\s{0,120}\(\s{0,120}"|EndpointConfiguration\s{0,120}\(\s{0,120}"/u.test(match[2]!) }));
  for (const match of text.matchAll(/^[ \t]*import\s{1,40}(?:software\.amazon\.awssdk\.services|com\.amazonaws\.services)\.([a-z0-9]+)\./gmu)) {
    const id = normalizeAwsService(match[1]!, "java");
    const explicit = id !== undefined && builders.some((builder) => builder.explicit && builder.name === id.replace(/-/gu, ""));
    const item = awsClientCandidate(path, text, match.index, match[1]!, explicit, "java");
    if (item !== undefined) found.push(item);
  }
  return found;
}


export const detectJava: Detector = async (context) => {
  const found = await detectJavaBuild(context);
  const dependencies = await javaManifestCandidates(context.repo);
  return dependencies.length === 0 ? found : { ...found, dependencies };
};
