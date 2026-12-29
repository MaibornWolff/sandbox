import { z } from "zod";
import { NETWORK_POLICIES } from "#modules/workspace-setup/index.js";
import { result, selection, strings, tools } from "../schema-fields.js";

export const resultSchema = z.object({
  ...result,
  scope: z.string(),
  tools: strings,
  runtime: z.string().nullable(),
  created: strings,
  updated: strings.optional(),
  failures: z.array(z.object({ path: z.string(), error: z.string() })),
  skipped: strings,
});

export const toolSelection = z.object({
  ...selection,
  id: z.literal("init"),
  scope: z.string(),
  choices: tools,
  runtimes: strings,
  networkPresets: z.array(z.enum(NETWORK_POLICIES)).optional(),
  networkPreset: z.enum(NETWORK_POLICIES).optional(),
  paths: strings,
});

export const fileSelection = z.object({
  ...selection,
  id: z.literal("init-files"),
  scope: z.string(),
  hash: z.string(),
  files: z.array(
    z.object({
      id: z.string(),
      path: z.string(),
      replacement: z.string(),
      supplement: z.string().optional(),
    }),
  ),
});

export const schema = z.union([resultSchema, toolSelection, fileSelection]);
