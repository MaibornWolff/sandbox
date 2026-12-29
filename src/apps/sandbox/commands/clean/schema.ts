import { z } from "zod";
import {
  action,
  failures,
  lifecycleScope,
  prompt,
  result,
} from "../schema-fields.js";

const clean = {
  ...lifecycleScope,
  data: z.boolean(),
  resources: z.array(action),
};

export const schema = z.union([
  z.object({
    ...result,
    ...clean,
    completed: z.array(action),
    skipped: z.array(action),
    failures,
    images: z.object({ removed: z.int(), freedSpace: z.string() }).nullable(),
  }),
  z.object({ ...clean, ...prompt, id: z.literal("clean") }),
]);
