// Go detector: go.mod (one module), go.work (a workspace) and the commands a Go repository's own files support. Generic: nothing here is specific to one customer or one build host.
// Every value is cited (file and line) or comes from the tool's own default (cited as `detector:go`). Only the top-level go.mod / go.work are read, plus the root go.sum, vendor/modules.txt and the file list.
// Nested modules are never guessed at: `./...` skips a directory that has its own go.mod, so a nested module with tests is a note and a question, not a command. A workspace gets one explicit pattern per `use` directory.
// Reports: `go test` writes no file by itself, and Rovara never wraps the customer's command in a shell, so a JUnit report is proposed only when the module already depends on gotestsum (go.mod names it),
// run with `go run` at the version go.mod pins. Coverage is a Go cover profile written by the proposed `-coverprofile` flag; the reader for it is in verification/changed-coverage.ts.
// No per-test selection is proposed: `go test` takes packages, the selection template (`{tests}`) is filled with test ids that are files, and a file argument makes `go test` build only those files, not the package.
import { awsClientCandidate, candidate, gcpClientFamily, isOwnedElsewhere, mergeCandidates, normalizeAwsService, scanDrivers, type DriverRule } from "./dependency-candidates.js";
import { type DependencyCandidate, type Detector, type RepositoryReader } from "./types.js";
import { MAX_WORKSPACE_DIRS, detectGoBuild, goDirectives, safeRelative, unquote } from "../scan/go.js";
/** A module of the repository: its module path and its directory from the repository root. The worker's coverage reader has the same shape. */
export interface GoModuleRoot { path: string; dir: string }

const MODULE_PATH = /^[A-Za-z0-9][A-Za-z0-9._~/-]{0,300}$/u;

/**
 * The module paths and directories of the repository, as the cover-profile reader needs them to turn an import path into a repository path: the top-level go.mod's module, and every `use` directory of
 * a go.work. A module whose go.mod cannot be read or has no readable module path is left out (its coverage then reads as outside every module, never as another module's). Bounded: at most 21 files.
 */
export async function readGoModuleRoots(repo: RepositoryReader): Promise<GoModuleRoot[]> {
  const dirs: string[] = [];
  if (repo.paths.includes("go.work")) {
    const work = await repo.read("go.work");
    for (const directive of work === undefined ? [] : goDirectives(work, "use")) {
      const dir = safeRelative(unquote(directive.value));
      if (dir !== undefined && !dirs.includes(dir) && dirs.length < MAX_WORKSPACE_DIRS + 1) dirs.push(dir);
    }
  } else if (repo.paths.includes("go.mod")) dirs.push(".");
  const roots: GoModuleRoot[] = [];
  for (const dir of dirs) {
    const file = dir === "." ? "go.mod" : `${dir}/go.mod`;
    const text = repo.paths.includes(file) ? await repo.read(file) : undefined;
    const path = text === undefined ? undefined : unquote(goDirectives(text, "module")[0]?.value ?? "");
    if (path !== undefined && MODULE_PATH.test(path) && !roots.some((root) => root.path === path)) roots.push({ path, dir });
  }
  return roots;
}

// ---- dependencies (test services D4 manifests, D5 code)

const GO_MODULES: ReadonlyArray<[RegExp, string]> = [
  [/^github\.com\/(?:lib\/pq|jackc\/pgx(?:\/v\d+)?|jackc\/pgconn|uptrace\/bun\/driver\/pgdriver)$/u, "postgres"],
  [/^github\.com\/go-sql-driver\/mysql$/u, "mysql"],
  [/^github\.com\/(?:redis\/go-redis(?:\/v\d+)?|go-redis\/redis(?:\/v\d+)?|redis\/rueidis|gomodule\/redigo)$/u, "redis"],
  [/^go\.mongodb\.org\/mongo-driver(?:\/v2)?$/u, "mongodb"],
  [/^github\.com\/(?:segmentio\/kafka-go|IBM\/sarama|Shopify\/sarama|confluentinc\/confluent-kafka-go(?:\/v\d+)?|twmb\/franz-go)$/u, "kafka"],
  [/^github\.com\/(?:streadway\/amqp|rabbitmq\/amqp091-go)$/u, "rabbitmq"],
  [/^github\.com\/(?:elastic\/go-elasticsearch(?:\/v\d+)?|olivere\/elastic(?:\/v\d+)?)$/u, "elasticsearch"],
  [/^github\.com\/opensearch-project\/opensearch-go(?:\/v\d+)?$/u, "opensearch"],
  [/^github\.com\/bradfitz\/gomemcache$/u, "memcached"],
];
const AWS_GO_SERVICE = /^github\.com\/aws\/aws-sdk-go(?:-v2)?\/service\/([a-z0-9]+)(?:\/|$)/u;

function goModuleFamily(module: string): string | undefined {
  for (const [pattern, family] of GO_MODULES) if (pattern.test(module)) return family;
  // The GCP pack: `cloud.google.com/go/pubsub` (and `/v2`), `.../storage`, `.../spanner`, ...
  const google = /^cloud\.google\.com\/go\/([a-z0-9]+)(?:\/v\d+)?$/u.exec(module)?.[1];
  if (google !== undefined && gcpClientFamily(google) !== undefined) return gcpClientFamily(google);
  const raw = AWS_GO_SERVICE.exec(module)?.[1];
  const id = raw === undefined ? undefined : normalizeAwsService(raw, "go");
  return id === undefined || isOwnedElsewhere(`aws:${id}`) ? undefined : `aws:${id}`;
}

/** Candidates for the drivers and AWS SDK service modules every go.mod lists. Strength `mentioned`. */
export async function goManifestCandidates(repo: RepositoryReader): Promise<DependencyCandidate[]> {
  const found: DependencyCandidate[] = [];
  for (const path of repo.paths.filter((candidatePath) => /(?:^|\/)go\.mod$/u.test(candidatePath)).slice(0, 20)) {
    const text = await repo.read(path);
    if (text === undefined) continue;
    // One line at a time, each cut at 300 characters, with a pattern whose parts cannot overlap: a hostile go.mod costs time in proportion to its size.
    text.split("\n").slice(0, 5_000).forEach((raw, index) => {
      const match = /^[ \t]*(?:require[ \t]+)?([A-Za-z0-9._~/-]{3,200})[ \t]+v[0-9]/u.exec(raw.slice(0, 300));
      if (match === null || !match[1]!.includes(".")) return;
      const family = goModuleFamily(match[1]!);
      if (family !== undefined) found.push(candidate(family, "mentioned", { path, line: index + 1 }, { seenBy: ["driver"] }));
    });
  }
  return mergeCandidates(found);
}

const GO_IMPORT = (paths: string): RegExp => new RegExp(`"(?:${paths})(?:/[^"]*)?"`, "u");
export const GO_DRIVERS: readonly DriverRule[] = [
  { family: "postgres", uses: GO_IMPORT("github\\.com/lib/pq|github\\.com/jackc/pgx(?:/v\\d+)?"), call: /\bsql\.Open\s{0,120}\(|\bpgx\.Connect\s{0,120}\(|\bpgxpool\.New\s{0,120}\(/u },
  { family: "mysql", uses: GO_IMPORT("github\\.com/go-sql-driver/mysql"), call: /\bsql\.Open\s{0,120}\(|\bmysql\.NewConnector\s{0,120}\(/u },
  { family: "redis", uses: GO_IMPORT("github\\.com/redis/go-redis(?:/v\\d+)?|github\\.com/go-redis/redis(?:/v\\d+)?|github\\.com/redis/rueidis"), call: /\bredis\.New(?:Client|ClusterClient|FailoverClient)\s{0,120}\(|\brueidis\.NewClient\s{0,120}\(/u },
  { family: "mongodb", uses: GO_IMPORT("go\\.mongodb\\.org/mongo-driver(?:/v2)?"), call: /\bApplyURI\s{0,120}\(|\bmongo\.Connect\s{0,120}\(/u },
  { family: "kafka", uses: GO_IMPORT("github\\.com/segmentio/kafka-go|github\\.com/IBM/sarama|github\\.com/Shopify/sarama|github\\.com/confluentinc/confluent-kafka-go(?:/v\\d+)?"), call: /\bkafka\.(?:NewWriter|NewReader|Dial|DialContext|NewProducer|NewConsumer)\s{0,120}\(|\bsarama\.New(?:SyncProducer|AsyncProducer|Consumer|Client)\s{0,120}\(/u },
  { family: "rabbitmq", uses: GO_IMPORT("github\\.com/streadway/amqp|github\\.com/rabbitmq/amqp091-go"), call: /\bamqp\.Dial(?:Config)?\s{0,120}\(/u },
  { family: "elasticsearch", uses: GO_IMPORT("github\\.com/elastic/go-elasticsearch(?:/v\\d+)?|github\\.com/olivere/elastic(?:/v\\d+)?"), call: /\belasticsearch\.NewClient\s{0,120}\(|\belastic\.NewClient\s{0,120}\(/u },
  { family: "opensearch", uses: GO_IMPORT("github\\.com/opensearch-project/opensearch-go(?:/v\\d+)?"), call: /\bopensearch\.NewClient\s{0,120}\(/u },
  { family: "memcached", uses: GO_IMPORT("github\\.com/bradfitz/gomemcache/memcache"), call: /\bmemcache\.New\s{0,120}\(/u },
  // The GCP pack (L4-E8). A client built with option.WithEndpoint("...") is flagged.
  { family: "pubsub", uses: GO_IMPORT("cloud\\.google\\.com/go/pubsub(?:/v\\d+)?"), call: /\bpubsub\.NewClient\s{0,120}\(/u },
  { family: "firestore", uses: GO_IMPORT("cloud\\.google\\.com/go/firestore"), call: /\bfirestore\.NewClient\s{0,120}\(/u },
  { family: "datastore", uses: GO_IMPORT("cloud\\.google\\.com/go/datastore"), call: /\bdatastore\.NewClient\s{0,120}\(/u },
  { family: "bigtable", uses: GO_IMPORT("cloud\\.google\\.com/go/bigtable"), call: /\bbigtable\.New(?:Admin)?Client\s{0,120}\(/u },
  { family: "spanner", uses: GO_IMPORT("cloud\\.google\\.com/go/spanner"), call: /\bspanner\.NewClient\s{0,120}\(/u },
  { family: "gcs", uses: GO_IMPORT("cloud\\.google\\.com/go/storage"), call: /\bstorage\.NewClient\s{0,120}\(/u },
  { family: "bigquery", uses: GO_IMPORT("cloud\\.google\\.com/go/bigquery"), call: /\bbigquery\.NewClient\s{0,120}\(/u },
];

/** AWS SDK clients (a service package imported) and drivers a Go file uses (test services D5). A `BaseEndpoint` / `Endpoint` written as a string is flagged for every AWS service the file imports. */
export function goCodeCandidates(path: string, text: string): DependencyCandidate[] {
  const found = scanDrivers(path, text, GO_DRIVERS);
  const explicit = /\b(?:BaseEndpoint|Endpoint)\s{0,40}[:=]\s{0,40}aws\.String\(\s{0,120}"/u.test(text);
  for (const match of text.matchAll(/"github\.com\/aws\/aws-sdk-go(?:-v2)?\/service\/([a-z0-9]+)(?:\/[^"]*)?"/gu)) {
    const item = awsClientCandidate(path, text, match.index, match[1]!, explicit, "go");
    if (item !== undefined) found.push(item);
  }
  return found;
}

export const detectGo: Detector = async (context) => {
  const found = await detectGoBuild(context);
  const dependencies = await goManifestCandidates(context.repo);
  return dependencies.length === 0 ? found : { ...found, dependencies };
};
