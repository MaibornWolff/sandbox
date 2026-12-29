import { z } from "zod/v4";
import { HostCommandRuleSchema } from "#modules/host-command-escape/index.js";
import {
  APPLE_CONTAINER_DNS_MODES,
  DEFAULT_CONTAINER_RUNTIME_OPTIONS,
  RUNTIME_IDS,
  type RuntimeId,
} from "#platform/container-runtime/index.js";
import { CLIPBOARD_MODES, type Config } from "./config.js";
import { hookConfigSchema } from "./hook-config-schema.js";
import { microsandboxSchema } from "./microsandbox-options.js";
import { sizeInput } from "./size.js";

export type MergeStrategy = "accumulate" | "override";

type DefaultDecision = "runtime" | "value" | "optional";

interface ConfigFieldDefinition<
  ConfigKey extends keyof Config,
  Schema extends z.ZodType,
> {
  readonly configKey: ConfigKey;
  readonly schema: Schema;
  readonly type: string;
  readonly description: string;
  readonly mergeStrategy: MergeStrategy;
  readonly defaultDecision: DefaultDecision;
  readonly defaultValue?: Config[ConfigKey];
  // Needed as the the TOML-facing default can differ from the internal configuration value.
  readonly defaultDisplay?: string;
  readonly examples: readonly string[];
}

function defineField<ConfigKey extends keyof Config, Schema extends z.ZodType>(
  definition: ConfigFieldDefinition<ConfigKey, Schema>,
): ConfigFieldDefinition<ConfigKey, Schema> {
  return definition;
}

const persistPathInputSchema = z
  .strictObject({
    path: z.string(),
    default: z.string().optional(),
    global: z.boolean().optional(),
    only_if_exists: z.boolean().optional(),
    storage: z.enum(["bind", "disk"]).optional(),
    size: sizeInput.optional(),
    use_named_volume: z.string().optional().meta({
      deprecated: true,
      description:
        'Use storage = "disk" for new directories. Existing volume data is not migrated automatically.',
    }),
  })
  .refine((entry) => entry.size === undefined || entry.storage === "disk", {
    path: ["size"],
    message: 'size requires storage = "disk".',
  });

const sessionDefault: Config["session"] = {
  commandWrapper: [],
  wrapperConflict: false,
};

const settingsEntryInputSchema = z.union([
  z.string(),
  z.strictObject({
    path: z.string(),
    mode: z.enum(["mount", "copy"]).optional(),
    readonly: z.boolean().optional(),
  }),
]);

/**
 * The single machine-readable contract for TOML fields, resolved keys,
 * schema metadata, defaults, merge behavior, and reference examples.
 */
export const CONFIG_FIELD_CATALOG = {
  runtime: defineField({
    configKey: "runtime",
    schema: z.enum(RUNTIME_IDS).optional(),
    type: RUNTIME_IDS.map((id) => JSON.stringify(id)).join(" | "),
    description: "Container runtime to use.",
    mergeStrategy: "override",
    defaultDecision: "runtime",
    examples: [],
  }),
  runtimes: defineField({
    configKey: "runtimes",
    schema: z
      .strictObject({
        microsandbox: microsandboxSchema.optional(),
        "apple-container": z
          .strictObject({
            dns: z.enum(APPLE_CONTAINER_DNS_MODES).optional(),
          })
          .optional(),
      })
      .optional(),
    type: "table with apple-container or microsandbox options",
    description:
      "Apple DNS can use the runtime default, primary host DNS, or the host IPv6 bridge proxy. Select Microsandbox in user config. Projects can tighten its limits but cannot grant privileges or change builders. Microsandbox uses persist_disk (default: 20G) for new disks without an explicit size.",
    mergeStrategy: "override",
    defaultDecision: "value",
    defaultValue: DEFAULT_CONTAINER_RUNTIME_OPTIONS,
    examples: [
      '[runtimes.apple-container]\ndns = "host-ipv6"',
      '[runtimes.microsandbox]\nbuilder = "auto"\nnet_strict = true',
    ],
  }),
  readonly: defineField({
    configKey: "readonly",
    schema: z.boolean().optional(),
    type: "boolean",
    description:
      "Mount the project directory as read-only inside the container.",
    mergeStrategy: "override",
    defaultDecision: "value",
    defaultValue: false,
    examples: [],
  }),
  clipboard: defineField({
    configKey: "clipboard",
    schema: z
      .enum(CLIPBOARD_MODES, {
        error: 'Use clipboard = "enabled" or clipboard = "disabled".',
      })
      .optional(),
    type: '"enabled" | "disabled"',
    description:
      "Host clipboard access for attached sessions. Disabled sessions have no host clipboard reads or writes.",
    mergeStrategy: "override",
    defaultDecision: "value",
    defaultValue: "enabled",
    examples: ['"disabled"'],
  }),
  full_network: defineField({
    configKey: "fullNetwork",
    schema: z.boolean().optional(),
    type: "boolean",
    description:
      "Disable the network firewall entirely. All outbound traffic is allowed.",
    mergeStrategy: "override",
    defaultDecision: "value",
    defaultValue: false,
    examples: [],
  }),
  no_proxy: defineField({
    configKey: "noProxy",
    schema: z.boolean().optional(),
    type: "boolean",
    description: "Disable the HTTP proxy. Requires full_network = true.",
    mergeStrategy: "override",
    defaultDecision: "value",
    defaultValue: false,
    examples: [],
  }),
  shm_size: defineField({
    configKey: "shmSize",
    schema: z.string().optional(),
    type: "string",
    description:
      'Shared memory size for the container (e.g. for Chromium/Playwright). Example: "2g"',
    mergeStrategy: "override",
    defaultDecision: "optional",
    examples: ['"2g"'],
  }),
  session: defineField({
    configKey: "session",
    schema: z
      .strictObject({
        command_wrapper: z
          .array(z.string())
          .refine(
            (items) => items.length === 0 || items[0] !== "",
            "Wrapper executable must not be empty.",
          )
          .optional(),
      })
      .optional(),
    type: "table with command_wrapper: string[]",
    description:
      "Command prefix for shell and run sessions. A non-empty project prefix overrides the user prefix. An empty prefix does not override it. Install or mount the executable and its interpreter in the container.",
    mergeStrategy: "override",
    defaultDecision: "value",
    defaultValue: sessionDefault,
    defaultDisplay: "{ command_wrapper = [] }",
    examples: ['session = { command_wrapper = ["my-wrapper", "--"] }'],
  }),
  hooks: defineField({
    configKey: "hooks",
    schema: z.array(hookConfigSchema).optional(),
    type: "array of tables with event, command, optional wait, timeout, and on_error",
    description:
      'In-container commands for container.start, container.stop, session.start, and session.end. Each hook needs a nonempty command array. User hooks run before trusted project hooks. wait defaults to false. timeout is optional and accepts positive durations in ms, s, m, or h. on_error is start-only and defaults to "fail".',
    mergeStrategy: "accumulate",
    defaultDecision: "value",
    defaultValue: [],
    examples: [
      '[[hooks]]\nevent = "session.start"\ncommand = ["./scripts/session-helper", "start"]\nwait = true\ntimeout = "10s"',
    ],
  }),
  env: defineField({
    configKey: "env",
    schema: z.array(z.string()).optional(),
    type: "string[]",
    description:
      'Environment variables for each shell or command session, not container startup. Format: "VAR" (host passthrough) or "VAR=value" (explicit). Reserved: SANDBOX, SANDBOX_*, CLAUDE_CODE_SSE_PORT, DISPLAY, X11_AVAILABLE.',
    mergeStrategy: "accumulate",
    defaultDecision: "value",
    defaultValue: [],
    examples: ['["ANTHROPIC_API_KEY", "DEBUG=1"]'],
  }),
  mounts: defineField({
    configKey: "mounts",
    schema: z.array(z.string()).optional(),
    type: "string[]",
    description:
      "Additional directories to mount into the container. Format: /path | /path:rw | /src:/dst | ~/path | ./path. Default: read-only if no mode specified.",
    mergeStrategy: "accumulate",
    defaultDecision: "value",
    defaultValue: [],
    examples: ['["~/.aws:ro", "/data/shared:rw"]'],
  }),
  ports: defineField({
    configKey: "ports",
    schema: z.array(z.string()).optional(),
    type: "string[]",
    description:
      "Container ports to expose on the host. Format: port | host:container | interface:host:container.",
    mergeStrategy: "accumulate",
    defaultDecision: "value",
    defaultValue: [],
    examples: ['["3000", "8080:80", "127.0.0.1:9090:9090"]'],
  }),
  allow_network: defineField({
    configKey: "allowNetwork",
    schema: z.array(z.string()).optional(),
    type: "string[]",
    description:
      "Domains allowed through the outbound network firewall. Format: domain | *.domain | domain:port | domain:{port1,port2} | domain:* | domain:{*}. Default ports: 80, 443.",
    mergeStrategy: "accumulate",
    defaultDecision: "value",
    defaultValue: [],
    examples: [
      '["api.example.com", "*.github.com", "db.example.com:5432", "service.example.com:*"]',
    ],
  }),
  allow_host_commands: defineField({
    configKey: "allowHostCommands",
    schema: z.array(HostCommandRuleSchema).optional(),
    type: "array of matcher rules",
    description:
      'Structured argument-vector rules allowed for sandbox escape. Rules can include exact arguments, "?" for one argument, "*" for zero or more arguments, alternatives, regular expressions, repetition of at most 32 arguments, and load-time examples.',
    mergeStrategy: "accumulate",
    defaultDecision: "value",
    defaultValue: [],
    examples: [
      '[[allow_host_commands]]\npattern = ["git", ["status", "diff", "log"]]\ntest_match = [["git", "status"]]\ntest_no_match = [["git", "push"]]',
    ],
  }),
  settings: defineField({
    configKey: "settings",
    schema: z.array(settingsEntryInputSchema).optional(),
    type: 'array of strings or { path, mode = "mount" | "copy", readonly = true | false }',
    description:
      "Settings from ~/.config/sandbox/settings/. Strings mount read-only. Set readonly = false for a writable mount or local copy. Copy paths must be literal.",
    mergeStrategy: "accumulate",
    defaultDecision: "value",
    defaultValue: [],
    examples: [
      '["~/.claude/settings.json", { path = "~/.codex/config.toml", mode = "copy" }]',
    ],
  }),
  persist_paths: defineField({
    configKey: "persistPaths",
    schema: z.array(persistPathInputSchema).optional(),
    type: "array of objects",
    description:
      'Keep a path across restarts. Use storage = "bind" (default) or "disk" for runtime-managed directories. On Apple container and Microsandbox, size (such as "512M" or "10G") overrides the creation default for a disk. Set global to share across projects, only_if_exists to select existing paths, or default to initialize a bind-mounted file.',
    mergeStrategy: "accumulate",
    defaultDecision: "value",
    defaultValue: [],
    examples: [
      '[\n  { path = "~/.claude" },\n  { path = "~/.claude/.credentials.json", global = true, default = "{}" },\n  { path = "./node_modules", storage = "disk", only_if_exists = true },\n]',
    ],
  }),
} as const;

export function createCatalogDefaults(runtime: RuntimeId): Config {
  return {
    runtime,
    runtimes: structuredClone(DEFAULT_CONTAINER_RUNTIME_OPTIONS),
    mounts: [...(CONFIG_FIELD_CATALOG.mounts.defaultValue ?? [])],
    env: [...(CONFIG_FIELD_CATALOG.env.defaultValue ?? [])],
    session: {
      ...sessionDefault,
      commandWrapper: [...sessionDefault.commandWrapper],
    },
    hooks: [...(CONFIG_FIELD_CATALOG.hooks.defaultValue ?? [])],
    readonly: CONFIG_FIELD_CATALOG.readonly.defaultValue ?? false,
    clipboard: CONFIG_FIELD_CATALOG.clipboard.defaultValue ?? "enabled",
    persistPaths: [...(CONFIG_FIELD_CATALOG.persist_paths.defaultValue ?? [])],
    settings: [...(CONFIG_FIELD_CATALOG.settings.defaultValue ?? [])],
    ports: [...(CONFIG_FIELD_CATALOG.ports.defaultValue ?? [])],
    allowNetwork: [...(CONFIG_FIELD_CATALOG.allow_network.defaultValue ?? [])],
    allowHostCommands: [
      ...(CONFIG_FIELD_CATALOG.allow_host_commands.defaultValue ?? []),
    ],
    fullNetwork: CONFIG_FIELD_CATALOG.full_network.defaultValue ?? false,
    noProxy: CONFIG_FIELD_CATALOG.no_proxy.defaultValue ?? false,
  };
}
