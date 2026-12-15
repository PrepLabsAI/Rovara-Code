// Protected-resource change-set check for Code's model gateway deploy step (#1578).
import { fileURLToPath } from "node:url";
import type { ChangeRow, ChangeSetRecord } from "./types.js";

export const PROTECTED_PATH = fileURLToPath(new URL("./protected.json", import.meta.url));
const METADATA_TYPE = "AWS::CDK::Metadata";

export interface ImageRowRule {
  resourceType: string;
  logicalIdPattern: string;
  /** When set ("False"), the row is an image row only with this Replacement: an image change must not replace the service. */
  replacement?: "False";
}

/**
 * A row an image-only change may carry only as a no-op re-evaluation: CloudFormation lists the service's autoscaling target
 * (ResourceId reads the service's Name) and its policies (ScalingTargetId reads the target's Ref) as Modify, Replacement
 * Conditional, whenever the service is modified, even though nothing they read changes. Accepted only when every detail is
 * Dynamic, from `changeSource`, on one of `properties`, caused by the entity `causePattern` matches (group 1: its logical id),
 * and that cause is in the same change set and is not replaced.
 */
export interface ImageReevaluationRule extends ImageRowRule {
  properties: string[];
  changeSource: "ResourceAttribute" | "ResourceReference";
  causePattern: string;
}

export interface ProtectedList {
  schema: 1;
  parts: Record<string, Record<string, string>>;
  statefulTypes: string[];
  dataRewrites: Record<string, string[]>;
  imageRows: ImageRowRule[];
  imageReevaluationRows: ImageReevaluationRule[];
  imageOnlyCodePaths: string[];
}

export interface ProtectedResult {
  failures: string[];
  notes: string[];
  checkedRows: number;
}

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string" && item !== "");

function validateParts(parts: unknown): Record<string, Record<string, string>> {
  if (typeof parts !== "object" || parts === null || Array.isArray(parts)) throw new Error("protected.json: parts must be an object");
  const record = parts as Record<string, unknown>;
  const gateway = record.gateway;
  if (typeof gateway !== "object" || gateway === null || Object.keys(gateway).length === 0) {
    throw new Error("protected.json: parts.gateway must list its protected resources");
  }
  for (const [part, ids] of Object.entries(record)) {
    for (const [id, type] of Object.entries(ids as Record<string, unknown>)) {
      if (typeof type !== "string" || !/^AWS::[A-Za-z0-9]+::[A-Za-z0-9]+$/u.test(type)) {
        throw new Error(`protected.json: parts.${part}.${id} must name a resource type`);
      }
    }
  }
  return record as Record<string, Record<string, string>>;
}

function validateDataRewrites(rewrites: unknown): Record<string, string[]> {
  if (typeof rewrites !== "object" || rewrites === null || Array.isArray(rewrites)) {
    throw new Error("protected.json: dataRewrites must be an object of resource type -> property names");
  }
  for (const [type, names] of Object.entries(rewrites as Record<string, unknown>)) {
    if (!isStringList(names)) throw new Error(`protected.json: dataRewrites.${type} must be a non-empty list of property names`);
  }
  return rewrites as Record<string, string[]>;
}

function validateImageRows(rows: unknown): ImageRowRule[] {
  if (!Array.isArray(rows) || rows.length === 0) throw new Error("protected.json: imageRows must be a non-empty list");
  for (const rule of rows as Array<{ resourceType?: unknown; logicalIdPattern?: unknown; replacement?: unknown }>) {
    if (typeof rule.resourceType !== "string" || typeof rule.logicalIdPattern !== "string") {
      throw new Error("protected.json: each image row needs resourceType and logicalIdPattern");
    }
    if (rule.replacement !== undefined && rule.replacement !== "False") throw new Error("protected.json: an image row's replacement may only be \"False\"");
    new RegExp(rule.logicalIdPattern, "u");
  }
  return rows as ImageRowRule[];
}

function validateReevaluationRows(rows: unknown): ImageReevaluationRule[] {
  if (rows === undefined) return [];
  if (!Array.isArray(rows)) throw new Error("protected.json: imageReevaluationRows must be a list");
  for (const rule of rows as Array<Partial<Record<keyof ImageReevaluationRule, unknown>>>) {
    if (typeof rule.resourceType !== "string" || typeof rule.logicalIdPattern !== "string" || typeof rule.causePattern !== "string") {
      throw new Error("protected.json: each image re-evaluation row needs resourceType, logicalIdPattern and causePattern");
    }
    if (!isStringList(rule.properties)) throw new Error("protected.json: each image re-evaluation row needs a non-empty properties list");
    if (rule.changeSource !== "ResourceAttribute" && rule.changeSource !== "ResourceReference") {
      throw new Error("protected.json: an image re-evaluation row's changeSource must be ResourceAttribute or ResourceReference");
    }
    new RegExp(rule.logicalIdPattern, "u");
    if (new RegExp(`${rule.causePattern}|`, "u").exec("")!.length < 2) throw new Error("protected.json: an image re-evaluation row's causePattern must capture the cause's logical id");
  }
  return rows as ImageReevaluationRule[];
}

export function parseProtected(raw: string): ProtectedList {
  let file: Partial<ProtectedList>;
  try { file = JSON.parse(raw) as Partial<ProtectedList>; } catch (error) {
    throw new Error(`protected.json is not JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (file.schema !== 1) throw new Error("protected.json: schema must be 1");
  const parts = validateParts(file.parts);
  if (!isStringList(file.statefulTypes)) throw new Error("protected.json: statefulTypes must be a non-empty list");
  if (!isStringList(file.imageOnlyCodePaths)) throw new Error("protected.json: imageOnlyCodePaths must be a non-empty list");
  const dataRewrites = validateDataRewrites(file.dataRewrites);
  const imageRows = validateImageRows(file.imageRows);
  const imageReevaluationRows = validateReevaluationRows(file.imageReevaluationRows);
  return { schema: 1, parts, statefulTypes: file.statefulTypes, dataRewrites, imageRows, imageReevaluationRows, imageOnlyCodePaths: file.imageOnlyCodePaths };
}

export function isReplacement(row: ChangeRow): boolean {
  return row.replacement === "True" || row.replacement === "Conditional";
}

const imageRuleOf = (list: ProtectedList, row: ChangeRow): ImageRowRule | undefined =>
  list.imageRows.find((rule) => rule.resourceType === row.resourceType && new RegExp(rule.logicalIdPattern, "u").test(row.logicalId));

function isImageRow(list: ProtectedList, row: ChangeRow): boolean {
  const rule = imageRuleOf(list, row);
  return row.action === "Modify" && rule !== undefined && (rule.replacement === undefined || row.replacement === rule.replacement);
}

/**
 * The rows of an image-only change accepted as no-op re-evaluations. A cause is stable when its own row is an image row with
 * Replacement False (the service keeps its Name) or is itself accepted here (the target keeps its Ref); repeated to a fixed
 * point so the policies follow the target. A Static detail, any other property, source or cause, a cause missing from the change
 * set, a replaced cause, or a row that would certainly be replaced (Replacement True) is never accepted.
 */
export function acceptedReevaluations(list: ProtectedList, rows: readonly ChangeRow[]): Set<string> {
  const byId = new Map(rows.map((row) => [row.logicalId, row]));
  const accepted = new Set<string>();
  const ruleOf = (row: ChangeRow) => list.imageReevaluationRows.find((rule) => rule.resourceType === row.resourceType && new RegExp(rule.logicalIdPattern, "u").test(row.logicalId));
  const stableCause = (id: string) => {
    const cause = byId.get(id);
    if (cause === undefined) return false;
    return accepted.has(id) || (isImageRow(list, cause) && cause.replacement === "False");
  };
  const isNoOp = (row: ChangeRow, rule: ImageReevaluationRule) =>
    row.action === "Modify" && row.replacement !== "True" && row.details !== undefined && row.details.length > 0
    && row.details.every((detail) => {
      const cause = detail.causingEntity === null ? null : new RegExp(rule.causePattern, "u").exec(detail.causingEntity);
      return detail.evaluation === "Dynamic" && detail.changeSource === rule.changeSource
        && rule.properties.some((name) => detail.target === `Properties:${name}`)
        && cause !== null && cause[1] !== undefined && cause[1] !== row.logicalId && stableCause(cause[1]);
    });
  for (let grew = true; grew;) {
    grew = false;
    for (const row of rows) {
      if (accepted.has(row.logicalId)) continue;
      const rule = ruleOf(row);
      if (rule !== undefined && isNoOp(row, rule)) { accepted.add(row.logicalId); grew = true; }
    }
  }
  return accepted;
}

function checkProtectedRow(
  list: ProtectedList,
  listed: Record<string, string>,
  stateful: ReadonlySet<string>,
  row: ChangeRow,
  where: string,
): string[] {
  const failures: string[] = [];
  const isListed = Object.hasOwn(listed, row.logicalId);
  const isStateful = stateful.has(row.resourceType);
  if (!isListed && !isStateful) return failures;
  const why = isListed ? "on the protected list" : `a ${row.resourceType} (stateful type)`;
  if (row.action === "Remove") failures.push(`${where} would be removed; it is ${why}`);
  else if (row.action === "Dynamic") failures.push(`${where} has a Dynamic change; it is ${why}`);
  else if (isReplacement(row)) failures.push(`${where} would be replaced (Replacement=${row.replacement}); it is ${why}`);
  const rewrites = list.dataRewrites[row.resourceType];
  if (rewrites !== undefined && row.action === "Modify" && !isReplacement(row)) {
    failures.push(...checkDataRewrites(row, rewrites, where, why));
  }
  if (isListed && listed[row.logicalId] !== row.resourceType) {
    failures.push(`${where} is listed with the type ${listed[row.logicalId]}: the list and the template disagree`);
  }
  return failures;
}

function checkDataRewrites(row: ChangeRow, rewrites: readonly string[], where: string, why: string): string[] {
  if (row.changedProperties === undefined) {
    return [`${where}: the change set gave no property details, so an in-place data rewrite cannot be ruled out (failing closed); it is ${why}`];
  }
  const failures: string[] = [];
  for (const name of row.changedProperties) {
    if (name.startsWith("Properties:") && rewrites.includes(name.slice("Properties:".length))) {
      failures.push(`${where} changes ${name.slice("Properties:".length)} in place, which rewrites or drops its data; it is ${why}`);
    }
  }
  return failures;
}

export function checkProtected(list: ProtectedList, record: Pick<ChangeSetRecord, "part" | "rows">, options: { imageOnly: boolean }): ProtectedResult {
  const failures: string[] = [];
  const notes: string[] = [];
  let checkedRows = 0;
  const stateful = new Set(list.statefulTypes);
  const listed = list.parts[record.part] ?? {};
  const reevaluations = options.imageOnly ? acceptedReevaluations(list, record.rows) : new Set<string>();
  for (const row of record.rows) {
    checkedRows += 1;
    if (row.resourceType === METADATA_TYPE) continue;
    const where = `${record.part}/${row.logicalId} (${row.resourceType})`;
    failures.push(...checkProtectedRow(list, listed, stateful, row, where));
    if (options.imageOnly && !isImageRow(list, row) && !reevaluations.has(row.logicalId)) {
      const rule = imageRuleOf(list, row);
      failures.push(rule?.replacement !== undefined && row.action === "Modify"
        ? `${where}: an image-only change may change it only with Replacement=${rule.replacement}, not ${row.replacement ?? "unknown"}`
        : `${where}: ${row.action} is not one of the image rows, but the gateway infra is unchanged (image-only change)`);
    }
  }
  if (options.imageOnly) notes.push("gateway: image-only change, rows limited to the known image rows");
  if (reevaluations.size > 0) notes.push(`gateway: accepted as no-op Dynamic re-evaluations of an unreplaced cause: ${[...reevaluations].join(", ")}`);
  return { failures, notes, checkedRows };
}
