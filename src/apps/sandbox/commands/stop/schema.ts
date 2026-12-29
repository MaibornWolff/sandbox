import { z } from "zod";
import { failures, lifecycleScope, prompt, result } from "../schema-fields.js";

const stop = {
  ...lifecycleScope,
  resources: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      sessions: z
        .array(z.object({ id: z.string().nullable(), pid: z.int() }))
        .nullable(),
    }),
  ),
};

export const schema = z.union([
  z.object({ ...result, ...stop, completed: z.array(z.string()), failures }),
  z.object({ ...stop, ...prompt, id: z.literal("stop") }),
]);
