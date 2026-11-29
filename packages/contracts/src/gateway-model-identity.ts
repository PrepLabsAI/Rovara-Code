import { z } from "zod";
/** Approved lossless identity for a connected gateway model. No credential material. */
export const GatewayModelIdentitySchema = z.object({
  provider: z.literal("openrouter"),
  sourceId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/u),
  connectionRevision: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/u),
  // vendor/model with an optional one-word :variant (`:free`). `auto` and `free` name OpenRouter's own routers: another vendor's model may not take them.
  modelId: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}\/[a-z0-9][a-z0-9._-]{0,62}(?::[a-z0-9][a-z0-9._-]{0,31})?$/u).refine(value => { const [vendor = "", rest = ""] = value.split("/"); return vendor === "openrouter" || !["auto", "free"].includes(rest.split(":")[0]!); }),
}).strict();
export type GatewayModelIdentity = z.infer<typeof GatewayModelIdentitySchema>;
