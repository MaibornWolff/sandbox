import { z } from "zod";

export const result = {
  schemaVersion: z.literal(1),
  type: z.literal("result"),
};

export const lifecycleScope = { runtime: z.string(), all: z.boolean() };

export const prompt = {
  schemaVersion: z.literal(1),
  type: z.literal("confirmation"),
  message: z.string(),
  context: z.string(),
  default: z.literal(false),
};

export const action = z.object({ action: z.string(), resource: z.string() });

export const failures = z.array(action.extend({ error: z.string() }));

export const strings = z.array(z.string());

export const selection = {
  schemaVersion: z.literal(1),
  type: z.literal("selection"),
  message: z.string(),
  context: z.string(),
  default: strings,
};

export const tools = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
    requires: strings,
  }),
);
