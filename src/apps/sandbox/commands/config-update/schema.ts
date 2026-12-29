import { z } from "zod";
import { result, selection, strings, tools } from "../schema-fields.js";

const file = z.object({
  id: z.string(),
  path: z.string(),
  action: z.string(),
  error: z.string().optional(),
});

const plan = { ...selection, scope: z.string(), unknownTools: strings };

export const resultSchema = z.object({
  ...result,
  scope: z.string(),
  unknownTools: strings,
  configured: z.boolean(),
  files: z.array(file),
});

const toolSelection = z.object({
  ...plan,
  id: z.literal("config-tools"),
  choices: tools,
});

export const fileSelection = z.object({
  ...plan,
  id: z.literal("config-files"),
  hash: z.string(),
  files: z.array(file.extend({ replacement: z.string().optional() })),
});

export const schema = z.union([resultSchema, toolSelection, fileSelection]);
