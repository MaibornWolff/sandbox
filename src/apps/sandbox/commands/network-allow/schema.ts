import { z } from "zod";
import { result, selection, strings } from "../schema-fields.js";

export const schema = z.union([
  z.object({
    ...result,
    available: z.boolean(),
    added: strings,
    skipped: strings,
    failures: strings,
    target: z.string().nullable(),
    path: z.string().nullable(),
  }),
  z.object({
    ...selection,
    id: z.literal("network-allow"),
    choices: z.array(
      z.object({ value: z.string(), disabled: z.string().optional() }),
    ),
    targets: strings,
    failures: strings,
  }),
]);
