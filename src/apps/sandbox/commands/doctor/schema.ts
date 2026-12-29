import { z } from "zod";
import { result, strings } from "../schema-fields.js";

export const schema = z.object({
  ...result,
  summary: z.object({ errors: z.int(), warnings: z.int() }),
  checks: z.array(
    z.object({
      id: z.string(),
      errors: strings,
      warnings: strings,
      runtime: z.string().nullable().optional(),
      available: z.boolean().optional(),
      version: z.string().nullable().optional(),
      memoryScope: z.string().optional(),
      memoryOk: z.boolean().optional(),
      memoryGB: z.number().nullable().optional(),
      valid: z.boolean().optional(),
      exists: z.boolean().optional(),
      dirExists: z.boolean().optional(),
      matchedFiles: strings.optional(),
      unmatchedPatterns: strings.optional(),
    }),
  ),
});
