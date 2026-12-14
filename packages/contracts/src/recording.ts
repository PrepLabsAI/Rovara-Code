import { z } from "zod";

// A request contains sampled JPEGs, never a URL or a provider file id. Audio is opt-in mono s16le at 16 kHz.
// Bound length before matching, decoding or doing any model work. Four frames and 45 seconds fit both Lambda hops.
export const recordingBytes = 2_600_000;
const clean = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const base64 = (max: number) => z.string().min(4).max(max).regex(/^[A-Za-z0-9+/]+={0,2}$/u).refine((v) => v.length % 4 === 0);
const frame = z.object({ atMs: z.number().int().min(0).max(45_000), jpeg: base64(150_000).refine(v => v.startsWith("/9j/")) }).strict();
export const RecordingRequest = z.object({
  mode: z.enum(["workspace", "astra"]), durationMs: z.number().int().positive().max(45_000),
  notes: z.string().trim().max(1_500), frames: z.array(frame).min(1).max(4), pcm: base64(1_920_000).optional(),
}).strict().refine(v => v.frames.every((f,i) => f.atMs < v.durationMs && (i === 0 || f.atMs > v.frames[i-1]!.atMs)) &&
  (v.pcm === undefined || (v.mode === "astra" && v.pcm.length <= Math.ceil(v.durationMs * 32 / 3) * 4)) &&
  (!!v.notes || v.pcm !== undefined));
export const RecordingDraft = z.object({
  change: clean(650), preserve: z.array(clean(180)).max(3), checks: z.array(clean(180)).min(1).max(4),
  questions: z.array(clean(180)).max(3),
  evidence: z.array(z.object({ frame: z.number().int().min(1).max(4), observation: clean(160) }).strict()).min(1).max(4),
}).strict();
export type RecordedInput = z.infer<typeof RecordingRequest>;
export type RecordedDraft = z.infer<typeof RecordingDraft>;
