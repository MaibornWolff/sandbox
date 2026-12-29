import { z } from "zod";
import { result, strings } from "../schema-fields.js";

export const schema = z.object({
  ...result,
  projectTrust: z.enum(["trusted", "no-config", "no-entry", "hash-mismatch"]),
  projectRoot: z.string(),
  warnings: strings,
  config: z.object({
    runtime: z.string(),
    runtimes: z.object({
      "apple-container": z.object({ dns: z.string() }),
      microsandbox: z.object({
        builder: z.string(),
        cpus: z.number(),
        memoryBytes: z.number(),
        rootDiskBytes: z.number(),
        persistDiskBytes: z.number(),
        bindMountQuotaBytes: z.union([z.number(), z.literal("unlimited")]),
        netStrict: z.boolean(),
        dnsRebindProtection: z.boolean(),
        guestRoot: z.boolean(),
        nestedVirtualization: z.boolean(),
        containerEngines: strings.readonly(),
        containerEngineDiskBytes: z.number(),
        containerEnginePersist: z.boolean(),
      }),
    }),
    mounts: strings,
    env: strings,
    session: z.object({ wrapper: z.boolean(), wrapperConflict: z.boolean() }),
    hooks: z.array(
      z.object({
        event: z.string(),
        wait: z.boolean(),
        timeoutMs: z.number().optional(),
        onError: z.string().optional(),
      }),
    ),
    readonly: z.boolean(),
    clipboard: z.string(),
    persistPaths: z.array(
      z.object({
        path: z.string(),
        global: z.boolean(),
        onlyIfExists: z.boolean(),
        storage: z.string().optional(),
        sizeBytes: z.number().optional(),
        useNamedVolume: z.string().optional(),
      }),
    ),
    settings: z.array(
      z.object({ path: z.string(), mode: z.string(), readonly: z.boolean() }),
    ),
    ports: strings,
    allowNetwork: strings,
    allowHostCommands: strings,
    fullNetwork: z.boolean(),
    noProxy: z.boolean(),
    shmSize: z.string().optional(),
  }),
});
