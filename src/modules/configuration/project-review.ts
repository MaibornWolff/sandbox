import { createHash } from "node:crypto";
import { z } from "zod";
import type { Matcher } from "#modules/host-command-escape/index.js";
import { listEnvReferences } from "#platform/environment/index.js";
import { splitColonString } from "#shared/text/index.js";
import type { PersistPathInput } from "./config.js";
import type { CONFIG_FIELD_CATALOG } from "./config-field-catalog.js";
import {
  normalizeSettingsEntry,
  type TomlConfig,
} from "./toml-config-schema.js";

const strings = z.array(z.string());

const permissionsSchema = z.object({
  readonly: z.boolean().optional(),
  full_network: z.boolean().optional(),
  no_proxy: z.boolean().optional(),
  clipboard: z.string().optional(),
  runtime: z.string().optional(),
  runtimes: z.record(z.string(), z.unknown()).optional(),
  shm_size: z.string().optional(),
  mounts: z.array(
    z.object({
      source: z.string(),
      target: z.string(),
      mode: z.enum(["ro", "rw"]),
    }),
  ),
  allow_network: strings.optional(),
  ports: strings.optional(),
  env: strings.optional(),
  env_sources: z
    .array(
      z.object({
        name: z.string(),
        source: z.enum(["passthrough", "assignment"]),
        references: strings,
      }),
    )
    .optional(),
  allow_host_commands: z
    .array(
      z.object({
        executable: z.string(),
        matchers: z.array(
          z.enum(["literal", "regex", "repeat", "alternatives"]),
        ),
        fingerprint: z.string(),
      }),
    )
    .optional(),
  settings: z
    .array(
      z.object({ path: z.string(), mode: z.string(), readonly: z.boolean() }),
    )
    .optional(),
  persist_paths: z
    .array(
      z.object({
        path: z.string(),
        global: z.boolean().optional(),
        use_named_volume: z.string().optional(),
        storage: z.string().optional(),
        size: z.string().optional(),
        only_if_exists: z.boolean().optional(),
      }),
    )
    .optional(),
  hooks: z
    .array(
      z.object({
        event: z.string(),
        wait: z.boolean(),
        fingerprint: z.string(),
      }),
    )
    .optional(),
  session: z
    .object({ wrapper: z.boolean(), fingerprint: z.string() })
    .optional(),
  dockerfiles: strings,
});

const delta = z.object({ added: strings, removed: strings, modified: strings });

type Permissions = z.infer<typeof permissionsSchema>;

type ReviewedFields = {
  [K in keyof typeof CONFIG_FIELD_CATALOG]: Permissions[K];
};

const snapshotSchema = z.object({
  version: z.literal(1),
  permissions: permissionsSchema,
  files: z.record(z.string(), z.string()),
});

export type ReviewSnapshot = z.infer<typeof snapshotSchema>;

export const confirmationSchema = z.object({
  schemaVersion: z.literal(1),
  type: z.literal("confirmation"),
  id: z.literal("project-trust"),
  reason: z.enum(["no-entry", "hash-mismatch"]),
  message: z.string(),
  context: z.string(),
  directory: z.string(),
  configFile: z.string().nullable(),
  hash: z.string(),
  default: z.literal(false),
  permissions: permissionsSchema,
  changes: z.object({ permissions: delta, files: delta }).nullable(),
});

export type ProjectConfirmation = z.infer<typeof confirmationSchema>;

function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function reviewEnvironment(
  entry: string,
): NonNullable<Permissions["env_sources"]>[number] {
  const separator = entry.indexOf("=");
  if (separator === -1)
    return { name: entry, source: "passthrough", references: [] };
  return {
    name: entry.slice(0, separator),
    source: "assignment",
    references: listEnvReferences(entry.slice(separator + 1)),
  };
}

function matcherKind(item: Matcher) {
  if (typeof item === "string") return "literal";
  if ("repeat" in item) return "repeat";
  return "regex" in item ? "regex" : "alternatives";
}

function reviewPersistPath(input: PersistPathInput) {
  return {
    path: input.path,
    global: Boolean(input.global || input.use_named_volume),
    use_named_volume: input.use_named_volume,
    storage: input.storage,
    size: input.size,
    only_if_exists: input.only_if_exists,
  };
}

function reviewMount(mount: string) {
  const [source, target, mode] = splitColonString(mount);
  return permissionsSchema.shape.mounts.element.parse({ source, target, mode });
}

export function reviewPermissions(
  config: TomlConfig,
  mounts: readonly string[],
  files: Record<string, string>,
): Permissions {
  const envSources = config.env?.map(reviewEnvironment);
  const fields: ReviewedFields & Permissions = {
    readonly: config.readonly,
    full_network: config.full_network,
    no_proxy: config.no_proxy,
    clipboard: config.clipboard,
    runtime: config.runtime,
    runtimes: config.runtimes,
    shm_size: config.shm_size,
    allow_network: config.allow_network,
    ports: config.ports,
    mounts: mounts.map(reviewMount),
    env: envSources?.map(({ name }) => name),
    env_sources: envSources,
    allow_host_commands: config.allow_host_commands?.map(({ pattern }) => ({
      executable: pattern[0],
      matchers: pattern.slice(1).map(matcherKind),
      fingerprint: fingerprint(pattern),
    })),
    hooks: config.hooks?.map((hook) => ({
      event: hook.event,
      wait: hook.wait,
      fingerprint: fingerprint(hook),
    })),
    session: config.session && {
      wrapper: Boolean(config.session.command_wrapper?.length),
      fingerprint: fingerprint(config.session),
    },
    settings: config.settings?.map(normalizeSettingsEntry),
    persist_paths: config.persist_paths?.map(reviewPersistPath),
    dockerfiles: Object.keys(files).filter((name) =>
      /(^|\/)Dockerfile(?:\.|$)/i.test(name),
    ),
  };
  return permissionsSchema.parse(
    Object.fromEntries(
      Object.entries(fields).filter(([, value]) => value !== undefined),
    ),
  );
}

function comparablePermissions({ env_sources, ...fields }: Permissions) {
  return env_sources ? { ...fields, env: env_sources } : fields;
}

function changes(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
) {
  const keys = Object.keys(after);
  return {
    added: keys.filter((key) => !Object.hasOwn(before, key)),
    removed: Object.keys(before).filter((key) => !Object.hasOwn(after, key)),
    modified: keys.filter(
      (key) =>
        Object.hasOwn(before, key) &&
        JSON.stringify(before[key]) !== JSON.stringify(after[key]),
    ),
  };
}

export function reviewChanges(previous: unknown, current: ReviewSnapshot) {
  const baseline = snapshotSchema.safeParse(previous);
  if (!baseline.success) return null;
  return {
    permissions: changes(
      comparablePermissions(baseline.data.permissions),
      comparablePermissions(current.permissions),
    ),
    files: changes(baseline.data.files, current.files),
  };
}

export const trustSchema = z.union([
  confirmationSchema,
  z.object({
    schemaVersion: z.literal(1),
    type: z.literal("result"),
    reason: z.enum(["trusted", "approved", "no-config"]),
    hash: z.string().nullable(),
    directory: z.string(),
  }),
]);

export type TrustResponse = z.infer<typeof trustSchema>;
