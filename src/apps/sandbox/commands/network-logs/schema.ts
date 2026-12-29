import { z } from "zod";
import { result, strings } from "../schema-fields.js";

export const schema = z.object({
  ...result,
  available: z.boolean(),
  containers: strings,
  failures: z.array(z.object({ container: z.string(), error: z.string() })),
  entries: z.array(
    z.object({
      container: z.string(),
      image: z.string(),
      destination: z.string(),
      dstIp: z.string(),
      port: z.number(),
      count: z.number(),
      lastSeen: z.number(),
      status: z.enum(["ALLOWED", "BLOCKED"]),
    }),
  ),
  raw: z.array(
    z.object({
      container: z.object({ id: z.string(), image: z.string() }),
      sections: z
        .array(
          z.object({
            title: z.string(),
            diagnostic: z.object({
              output: z.string(),
              error: z.string().optional(),
            }),
          }),
        )
        .readonly(),
    }),
  ),
});
