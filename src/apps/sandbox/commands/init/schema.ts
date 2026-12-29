import { z } from "zod";
import { NETWORK_POLICIES } from "#modules/workspace-setup/index.js";
import { result, selection, strings, tools } from "../schema-fields.js";

const agentSettings = z
  .array(
    z.object({
      id: z.string(),
      copy: z.boolean(),
      skipPermissions: z.boolean(),
      overwrite: z.boolean(),
    }),
  )
  .optional();

export const resultSchema = z.object({
  ...result,
  mode: z.enum(["create-only", "review", "apply"]),
  context: z.string().optional(),
  agentSettings,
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
  requiredFlags: strings,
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
  agentSettings,
  scope: z.string(),
  hash: z.string(),
  tools: strings,
  removedTools: strings,
  files: z.array(
    z.object({
      id: z.string(),
      path: z.string(),
      action: z.enum(["create", "replace"]),
      diffBase: z.enum(["current", "template"]),
      diff: z.string(),
      replacement: z.string(),
      supplement: z.string().optional(),
    }),
  ),
});

export const schema = z.union([resultSchema, toolSelection, fileSelection]);
