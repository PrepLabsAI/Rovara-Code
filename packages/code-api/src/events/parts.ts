// The small pieces both event formats share: how an id, a company, a time, a name and a fingerprint are written. Nothing here is a status word or a catalog; those live with their format.
import { z } from "zod";

/** An event id: the key a collector drops duplicates by, so a retry of the same event is harmless. Letters, digits and `_ . : -`. */
export const EventIdSchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/u);
/** A company id as the log carries it (a deployment's own id; never a display name). */
export const EventCompanySchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
/** The time of an event: UTC with milliseconds, written exactly as `Date.prototype.toISOString` writes it, so two writers never spell one moment two ways. */
export const EventTimeSchema = z.string().refine((value) => {
  const at = Date.parse(value);
  return Number.isFinite(at) && new Date(at).toISOString() === value;
}, "expected UTC time with milliseconds, like 2026-11-29T10:15:30.123Z");
/** A dotted name (an action, a setting key): lower-case words joined by `.`, `-` or `:`. */
export const DOTTED_NAME = /^[a-z][a-z0-9_]*(?:[.:-][a-z0-9_]+)*$/u;
/** A reason code: lower-case words and `_`. A code, never a sentence. */
export const REASON_CODE = /^[a-z][a-z0-9_]{0,63}$/u;
/** A fingerprint: a SHA-256 digest as 64 lower-case hex characters. */
export const FingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/u);
/** A name of something an event is about (a task, a project): a short id, not text. */
export const SubjectIdSchema = z.string().min(1).max(256);
/** The readable name of a person or thing, kept beside its id. Erasable by design (the chained record keeps only a fingerprint). */
export const DisplayNameSchema = z.string().min(1).max(200);
/**
 * What a READER holds the same members to: far looser than the writer's patterns, because a reader that refuses a row for a longer id, a company id of another shape or a time without milliseconds leaves a hole
 * in the trail. An id and a company are non-empty text up to a size; a time is any text that reads as a date (`Date.parse`).
 */
export const ReaderEventIdSchema = z.string().min(1).max(300);
export const ReaderCompanySchema = z.string().min(1).max(128);
export const ReaderTimeSchema = z.string().min(1).max(64).refine((value) => Number.isFinite(Date.parse(value)), "expected a time");
/** What a list reader returns: the entries that read, and how many it could not read (so a screen can say "N entries could not be read" instead of showing a trail with holes). */
export interface ReadList<T> { events: T[]; skipped: number }
/** The most entries a list on an event may hold. */
export const EVENT_LIST_MAX = 8;
