import type { CommandPattern } from "#modules/host-command-escape/index.js";
import type {
  ContainerRuntimeOptions,
  RuntimeId,
} from "#platform/container-runtime/index.js";
import type { NetworkPortSelection } from "./network-port-selection.js";

export const CLIPBOARD_MODES = ["enabled", "disabled"] as const;

type ClipboardMode = (typeof CLIPBOARD_MODES)[number];

export interface AllowedNetwork {
  host: string;
  ports: NetworkPortSelection;
  wildcard: boolean;
}

export interface PersistPathInput {
  path: string;
  default?: string;
  global?: boolean;
  only_if_exists?: boolean;
  storage?: "bind" | "disk";
  size?: string;
  use_named_volume?: string;
}

export interface PersistPath {
  path: string;
  default?: string;
  global: boolean;
  onlyIfExists: boolean;
  storage?: "bind" | "disk";
  sizeBytes?: number;
  useNamedVolume?: string;
}

export type SettingsMode = "mount" | "copy";

export type SettingsEntryInput =
  | string
  | {
      path: string;
      mode?: SettingsMode;
      readonly?: boolean;
    };

export interface SettingsEntry {
  path: string;
  mode: SettingsMode;
  readonly: boolean;
}

export const HOOK_EVENTS = [
  "container.start",
  "container.stop",
  "session.start",
  "session.end",
] as const;

export type HookEvent = (typeof HOOK_EVENTS)[number];

export interface HookConfig {
  readonly event: HookEvent;
  readonly command: readonly string[];
  readonly wait: boolean;
  readonly timeoutMs?: number;
  readonly onError?: "fail" | "warn";
}

export interface Config {
  runtime: RuntimeId;
  runtimes: ContainerRuntimeOptions;
  mounts: string[];
  env: string[];
  session: { commandWrapper: string[]; wrapperConflict: boolean };
  hooks: readonly HookConfig[];
  readonly: boolean;
  clipboard: ClipboardMode;
  persistPaths: PersistPath[];
  settings: SettingsEntry[];
  ports: string[];
  allowNetwork: AllowedNetwork[];
  allowHostCommands: CommandPattern[];
  fullNetwork: boolean;
  noProxy: boolean;
  shmSize?: string;
}

export interface ConfigOverrides {
  mount?: string | string[];
  env?: string | string[];
  readonly?: boolean;
  port?: string | string[];
  allowNetwork?: string | string[];
  fullNetwork?: boolean;
  proxy?: boolean;
  trust?: boolean;
}

export interface TrustEntry {
  snapshot?: unknown;
  hash: string;
  trustedAt: string;
}

export interface TrustStore {
  version: 1;
  projects: Record<string, TrustEntry>;
}
