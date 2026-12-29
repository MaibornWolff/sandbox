import { z } from "zod";
import { result, selection, strings, tools } from "../schema-fields.js";

export const resultSchema = z.object({
  ...result,
  scope: z.string(),
  tools: strings,
  runtime: z.string().nullable(),
  created: strings,
  failures: z.array(z.object({ path: z.string(), error: z.string() })),
  skipped: strings,
});

export const toolSelection = z.object({
  ...selection,
  id: z.literal("init"),
  scope: z.string(),
  choices: tools,
  runtimes: strings,
  paths: strings,
});

export const schema = z.union([resultSchema, toolSelection]);
