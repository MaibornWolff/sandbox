import { z } from "zod";
import { result } from "../schema-fields.js";

export const schema = z.object({
  ...result,
  runtime: z.string(),
  imageName: z.string(),
  digest: z.string(),
  elapsedMs: z.number(),
  layers: z.array(
    z.object({
      type: z.enum(["base", "user", "project"]),
      image: z.string(),
      selected: z.boolean(),
      cache: z.boolean(),
      built: z.boolean(),
    }),
  ),
});
