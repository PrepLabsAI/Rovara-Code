// Python detector, test services only: the drivers and client libraries a project lists. Its install and check commands are the scan's (packages/environment).
import { awsClientCandidate, callArguments, candidate, gcpClientFamily, isOwnedElsewhere, mergeCandidates, normalizeAwsService, scanDrivers, type DriverRule } from "./dependency-candidates.js";
import { type DependencyCandidate, type Detector, type DetectorContext } from "./types.js";

// ---- dependencies (test services D4 manifests, D5 code)

/** Package name (lower case, `-` for `_` and `.`) to the family it is a driver or client for. */
const PY_PACKAGES: Readonly<Record<string, string>> = {
  psycopg2: "postgres", "psycopg2-binary": "postgres", psycopg: "postgres", "psycopg-binary": "postgres", asyncpg: "postgres", pg8000: "postgres",
  mysqlclient: "mysql", pymysql: "mysql", "mysql-connector-python": "mysql", aiomysql: "mysql", asyncmy: "mysql",
  pymongo: "mongodb", motor: "mongodb", mongoengine: "mongodb",
  redis: "redis", aioredis: "redis", "redis-py-cluster": "redis", "django-redis": "redis", valkey: "redis",
  "kafka-python": "kafka", "confluent-kafka": "kafka", aiokafka: "kafka",
  pika: "rabbitmq", "aio-pika": "rabbitmq",
  elasticsearch: "elasticsearch", "elasticsearch-dsl": "elasticsearch", "opensearch-py": "opensearch",
  pymemcache: "memcached", "python-memcached": "memcached",
  "pandas-gbq": "bigquery",
};
/** `google-cloud-<name>`: a Google Cloud client library of the GCP pack (`google-cloud-pubsub`, `google-cloud-storage`, ...), or undefined. */
const pyGoogleFamily = (name: string): string | undefined => {
  const short = /^google-cloud-([a-z0-9-]+)$/u.exec(name)?.[1];
  return short === undefined ? undefined : gcpClientFamily(short);
};
const PY_STUBS = /^(?:mypy-boto3|types-boto3|types-aiobotocore|boto3-stubs|types-aioboto3)-([a-z0-9-]+)$/u;
const PY_DEPENDENCY_SECTION = /dependenc|dependency-groups/u;

const pyName = (raw: string): string => raw.toLowerCase().replace(/[_.]/gu, "-");

/** Candidates for the drivers and client libraries a Python project lists in requirements*.txt, pyproject.toml (dependency tables and arrays only) or a Pipfile. Strength `mentioned`. */
export async function pythonManifestCandidates(repo: DetectorContext["repo"]): Promise<DependencyCandidate[]> {
  const found: DependencyCandidate[] = [];
  const files = repo.paths.filter((path) => /(?:^|\/)requirements[^/]*\.txt$/u.test(path) || path === "pyproject.toml" || path === "Pipfile").slice(0, 12);
  for (const path of files) {
    const text = await repo.read(path);
    if (text === undefined) continue;
    const plain = path.endsWith(".txt");
    let section = "";
    let inArray = false;
    text.split("\n").slice(0, 2_000).forEach((raw, index) => {
      const line = raw.trim();
      if (line.startsWith("#") || line === "" || line.length > 1_000) return;
      const header = /^\[([^\]]+)\]/u.exec(line);
      if (!plain && header !== null) { section = header[1]!.toLowerCase(); inArray = false; return; }
      let active = plain;
      if (!plain && path === "Pipfile") active = section === "packages" || section === "dev-packages";
      if (!plain && path === "pyproject.toml") {
        if (/^(?:dependencies|requires|dev|test|tests)\s{0,40}=\s{0,40}\[/u.test(line)) inArray = true;
        active = PY_DEPENDENCY_SECTION.test(section) || inArray;
        if (inArray && /\]\s{0,40}(?:#.*)?$/u.test(line)) inArray = false;
      }
      if (!active || (plain && /^-/u.test(line))) return;
      for (const token of line.matchAll(/(?:^|["'\s,])([A-Za-z0-9][A-Za-z0-9._-]{0,100})(?:\[([^\]\s]{0,200})\])?(?=[\s<>=!~;,"'\]#]|$)/gu)) {
        const name = pyName(token[1]!);
        const evidence = { path, line: index + 1 };
        const family = PY_PACKAGES[name] ?? pyGoogleFamily(name);
        if (family !== undefined) found.push(candidate(family, "mentioned", evidence, { seenBy: ["driver"] }));
        const stub = PY_STUBS.exec(name)?.[1];
        const services = name === "boto3-stubs" || name === "types-boto3" ? (token[2] ?? "").split(",") : stub !== undefined ? [stub] : [];
        for (const service of services) {
          const id = normalizeAwsService(service.trim(), "boto3");
          if (id !== undefined && !["essential", "full", "boto3", "lite"].includes(id) && !isOwnedElsewhere(`aws:${id}`)) found.push(candidate(`aws:${id}`, "mentioned", evidence, { seenBy: ["driver"] }));
        }
      }
    });
  }
  return mergeCandidates(found);
}

const IMPORT = (names: string): RegExp => new RegExp(`^[ \\t]*(?:import|from)\\s{1,40}(?:${names})\\b`, "mu");
/** `from google.cloud import pubsub_v1` (one or several names, on the line), `import google.cloud.storage`, `from google.cloud.firestore_v1 import ...`: the module names are the pack's. */
const PY_GOOGLE = (names: string): RegExp => new RegExp(`^[ \\t]*(?:(?:import|from)\\s{1,40}google\\.cloud\\.(?:${names})\\b|from\\s{1,40}google\\.cloud\\s{1,40}import\\s{1,40}\\(?\\s{0,40}(?:[A-Za-z0-9_]{1,60}(?:\\s{1,10}as\\s{1,10}[A-Za-z0-9_]{1,60})?\\s{0,10},\\s{0,10}){0,12}(?:${names})\\b)`, "mu");
export const PY_DRIVERS: readonly DriverRule[] = [
  { family: "postgres", uses: IMPORT("psycopg2|psycopg|asyncpg|pg8000"), call: /\b(?:psycopg2|psycopg|asyncpg|pg8000)\.(?:connect|create_pool|create_connection)\s{0,120}\(/u },
  { family: "mysql", uses: IMPORT("pymysql|MySQLdb|mysql\\.connector|aiomysql|asyncmy"), call: /\b(?:pymysql|MySQLdb|aiomysql|asyncmy|mysql\.connector)\.(?:connect|create_pool)\s{0,120}\(/u },
  { family: "redis", uses: IMPORT("redis|aioredis|valkey"), call: /\b(?:redis|aioredis|valkey)\.(?:Redis|StrictRedis|from_url|ConnectionPool|asyncio\.Redis)\s{0,120}\(|\b(?:Redis|StrictRedis)\s{0,120}\(/u },
  { family: "mongodb", uses: IMPORT("pymongo|motor|mongoengine"), call: /\b(?:MongoClient|AsyncIOMotorClient)\s{0,120}\(|\bmongoengine\.connect\s{0,120}\(/u },
  { family: "kafka", uses: IMPORT("kafka|confluent_kafka|aiokafka"), call: /\b(?:KafkaProducer|KafkaConsumer|AIOKafkaProducer|AIOKafkaConsumer|Producer|Consumer)\s{0,120}\(/u },
  { family: "rabbitmq", uses: IMPORT("pika|aio_pika"), call: /\b(?:pika\.ConnectionParameters|pika\.URLParameters|connect_robust)\s{0,120}\(/u },
  { family: "elasticsearch", uses: IMPORT("elasticsearch"), call: /\bElasticsearch\s{0,120}\(/u },
  { family: "opensearch", uses: IMPORT("opensearchpy"), call: /\bOpenSearch\s{0,120}\(/u },
  { family: "memcached", uses: IMPORT("pymemcache|memcache"), call: /\b(?:HashClient|Client)\s{0,120}\(/u },
  // The GCP pack (L4-E8). A client built with a string endpoint in its options is flagged, as for the other drivers.
  { family: "pubsub", uses: PY_GOOGLE("pubsub(?:_v1)?"), call: /\b(?:Publisher|Subscriber)(?:Async)?Client\s{0,120}\(/u },
  { family: "firestore", uses: PY_GOOGLE("firestore(?:_[a-z0-9_]{1,40})?"), call: /\bfirestore(?:_v1)?\.(?:Async)?Client\s{0,120}\(/u },
  { family: "datastore", uses: PY_GOOGLE("datastore(?:_[a-z0-9_]{1,40})?|ndb"), call: /\bdatastore\.Client\s{0,120}\(/u },
  { family: "bigtable", uses: PY_GOOGLE("bigtable(?:_[a-z0-9_]{1,40})?"), call: /\bbigtable\.Client\s{0,120}\(/u },
  { family: "spanner", uses: PY_GOOGLE("spanner(?:_[a-z0-9_]{1,40})?"), call: /\bspanner\.Client\s{0,120}\(/u },
  { family: "gcs", uses: PY_GOOGLE("storage"), call: /\bstorage\.Client\s{0,120}\(/u },
  { family: "bigquery", uses: PY_GOOGLE("bigquery(?:_storage(?:_v1)?|_v2)?"), call: /\bbigquery\.Client\s{0,120}\(/u },
];

/** AWS clients (`boto3.client("s3")`) and drivers a Python source file uses (test services D5). An `endpoint_url` written as a string is flagged: it bypasses the endpoint variables. */
export function pythonCodeCandidates(path: string, text: string): DependencyCandidate[] {
  const found = scanDrivers(path, text, PY_DRIVERS);
  if (/boto3|botocore|aioboto3|aiobotocore/u.test(text)) {
    for (const match of text.matchAll(/\.(?:client|resource)\(\s{0,120}(?:service_name\s{0,40}=\s{0,40})?["']([A-Za-z0-9_-]+)["']/gu)) {
      const open = text.indexOf("(", match.index);
      const args = callArguments(text, open);
      const item = awsClientCandidate(path, text, match.index, match[1]!, /\bendpoint_url\s{0,40}=\s{0,40}[fFrb]?["']/u.test(args), "boto3");
      if (item !== undefined) found.push(item);
    }
  }
  return found;
}

export const detectPython: Detector = async (context) => {
  const dependencies = await pythonManifestCandidates(context.repo);
  return dependencies.length === 0 ? {} : { dependencies };
};
