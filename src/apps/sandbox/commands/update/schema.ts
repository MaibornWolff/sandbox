import { z } from "zod";
import { prompt, result } from "../schema-fields.js";

export const schema = z.union([
  z.object({
    ...result,
    currentVersion: z.string(),
    latestVersion: z.string().nullable(),
    action: z.string(),
    next: z.string().nullable(),
  }),
  z.object({
    ...prompt,
    id: z.literal("cli-update"),
    currentVersion: z.string(),
    latestVersion: z.string(),
  }),
]);
