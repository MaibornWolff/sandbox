import { z } from "zod";
import { result, strings } from "../schema-fields.js";

export const schema = z.object({
  ...result,
  fields: z.array(
    z.object({
      tomlName: z.string(),
      type: z.string(),
      description: z.string(),
      mergeStrategy: z.string(),
      default: z.string(),
      examples: strings,
    }),
  ),
});
