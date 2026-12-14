import type { ProcessResult } from "#platform/process/index.js";
import type {
  ContainerExecOptions,
  SandboxExecProcess,
} from "./container-contract.js";

export type { SandboxExecProcess } from "./container-contract.js";

import type { SandboxContainerEngine } from "./runtime-options.js";
import type { RuntimeId } from "./runtime-types.js";

export interface SandboxImageBuilder {
  isAvailable(image: SandboxImage): Promise<boolean>;
  build(request: SandboxImageBuildRequest): Promise<SandboxImage>;
  removeUnused(
    request: SandboxImageCleanupRequest,
  ): Promise<SandboxImageCleanupResult>;
}

export interface SandboxImage {
  readonly reference: string;
  readonly digest: string;
}

export interface SandboxImageBuildRequest {
  readonly contextDirectory: string;
  readonly dockerfilePath: string;
  readonly tag: string;
  readonly buildArguments: Readonly<Record<string, string>>;
  readonly labels: Readonly<Record<string, string>>;
  readonly secrets: readonly SandboxImageBuildSecret[];
  readonly cachePolicy: "use" | "bypass";
  /** Preserve interactive build output when the command is user-facing. */
  readonly output: "interactive" | "silent";
}

export interface SandboxImageBuildSecret {
  readonly id: string;
  readonly environmentVariable: string;
}

export interface SandboxImageCleanupRequest {
  readonly builder?: "docker" | "podman";
  readonly candidates: readonly string[];
  readonly managedLabel: { readonly key: string; readonly value: string };
}

export interface SandboxImageCleanupResult {
  readonly removed: readonly SandboxImageCleanupRemoval[];
  readonly skipped: readonly SandboxImageCleanupSkip[];
  readonly estimatedReclaimedBytes: number;
}

export interface SandboxImageCleanupRemoval {
  readonly digest: string;
  readonly estimatedReclaimedBytes: number;
}

export interface SandboxImageCleanupSkip {
  readonly digest: string;
  readonly reason: "missing" | "unmanaged" | "tagged" | "in-use";
}

export interface SandboxRuntimeCapabilities {
  readonly networkEnforcement: "host" | "guest";
  readonly hostServices: "vsock" | "tcp";
}

export interface SandboxRuntime {
  readonly capabilities: SandboxRuntimeCapabilities;
  readonly runtime: RuntimeId;
  readonly instances: SandboxInstanceOperations;
  readonly storage: SandboxStorageOperations;
  ensureHostReady(): Promise<SandboxRuntimeInfo>;
  getCompatibilityIdentity(): Promise<string>;
  /** Share discovery through hash, reuse, and creation. Await all startup work inside the callback, but keep attached sessions outside it. */
  withInstanceStartup<T>(
    operation: () => Promise<T>,
    project?: string,
  ): Promise<T>;
  getDiskSpaceAdvice(): string;
}

export interface SandboxRuntimeInfo {
  readonly version: string;
  readonly hostAccessName: string;
  readonly memory: SandboxRuntimeMemoryInfo;
}

export type SandboxRuntimeMemoryInfo =
  | {
      readonly bytes: number;
      readonly scope: "shared-runtime-vm" | "per-instance-default";
    }
  | { readonly bytes: null; readonly scope: "unknown" };

export interface SandboxStorageOperations {
  ensure(spec: SandboxStorageSpec): Promise<SandboxStorage>;
  find(spec: SandboxStorageSpec): Promise<SandboxStorage | null>;
  remove(storage: SandboxStorage): Promise<void>;
}

export interface SandboxStorageSpec {
  readonly key: string;
  readonly scope: "global" | "project";
}

export interface SandboxStorage {
  readonly id: string;
}

export class SandboxInstanceNameConflictError extends Error {
  constructor(name: string, options?: ErrorOptions) {
    super(`Sandbox instance name is already in use: ${name}`, options);
  }
}

export interface SandboxInstanceOperations {
  reconcileOrphans?(): Promise<void>;
  list(query?: SandboxInstanceQuery): Promise<SandboxInstanceSummary[]>;
  inspect(id: string): Promise<SandboxInstanceDetails | null>;
  startDetached(spec: SandboxInstanceSpec): Promise<SandboxInstanceReference>;
  runAttached(
    spec: SandboxInstanceSpec,
    session: TerminalSessionOptions,
  ): Promise<CommandResult>;
  signal(id: string, signal: NodeJS.Signals): Promise<void>;
  stopAndRemove(id: string): Promise<void>;
  remove(id: string, options?: SandboxInstanceRemoveOptions): Promise<void>;
  exec(id: string, spec: SandboxExecSpec): Promise<CommandResult>;
  openExec(
    id: string,
    spec: SandboxExecSpec,
    options?: ContainerExecOptions,
  ): Promise<SandboxExecProcess>;
  execAttached(
    id: string,
    spec: SandboxExecSpec,
    session: TerminalSessionOptions,
  ): Promise<CommandResult>;
  readLogs(id: string, query?: SandboxLogQuery): Promise<string>;
  followLogs(
    id: string,
    request: SandboxLogFollowRequest,
  ): SandboxLogSubscription;
}

export interface SandboxInstanceQuery {
  readonly all?: boolean;
  readonly labels?: Readonly<Record<string, string | null>>;
  readonly states?: readonly SandboxInstanceState[];
}

export interface SandboxInstanceSummary extends SandboxInstanceReference {
  readonly name: string;
  readonly image: SandboxImage;
  readonly labels: Readonly<Record<string, string>>;
  readonly state: SandboxInstanceState;
  readonly startedAt: Date | null;
}

export interface SandboxInstanceDetails extends SandboxInstanceSummary {
  readonly vm?: SandboxVmSpec;
  readonly ports?: readonly PublishedPort[];
  readonly mounts: readonly SandboxMount[];
}

export interface SandboxInstanceReference {
  readonly physicalName?: string;
  readonly id: string;
}

export type SandboxInstanceState =
  | "created"
  | "running"
  | "paused"
  | "restarting"
  | "stopping"
  | "exited"
  | "dead"
  | "unknown";

interface SandboxTcpPermission {
  readonly kind: "domain" | "suffix" | "ip";
  readonly host: string;
  readonly ports: readonly number[] | "*";
}

export type SandboxNetworkPolicy = { readonly dnsRebindProtection: boolean } & (
  | { readonly mode: "full" }
  | {
      readonly mode: "dns-sni";
      readonly allow: readonly SandboxTcpPermission[];
    }
  | {
      readonly mode: "strict";
      readonly interceptedPorts: readonly [443];
      readonly allow: readonly SandboxTcpPermission[];
    }
);

export interface SandboxVmSpec {
  readonly network: SandboxNetworkPolicy;
  readonly cpus: number;
  readonly memoryBytes: number;
  readonly rootDiskBytes: number;
  readonly guestRoot: boolean;
  readonly nestedVirtualization: boolean;
  readonly engines: {
    readonly kinds: readonly SandboxContainerEngine[];
    readonly diskBytes: number;
    readonly persistent: boolean;
    readonly storageKey?: string;
  };
  readonly hostEndpoints: readonly {
    readonly guestPort: number;
    readonly socketPath: string;
  }[];
}

export interface SandboxInstanceSpec {
  readonly vm?: SandboxVmSpec;
  readonly name: string;
  readonly image: SandboxImage;
  readonly labels: Readonly<Record<string, string>>;
  readonly environment: Readonly<Record<string, string>>;
  readonly mounts: readonly SandboxMount[];
  readonly ports: readonly PublishedPort[];
  readonly init: boolean;
  readonly removeOnExit: boolean;
  readonly resources: SandboxResources;
  readonly security: SandboxSecurity;
}

export type SandboxMount =
  | {
      readonly type: "storage";
      readonly storage: SandboxStorage;
      readonly targetPath: string;
      readonly readOnly: boolean;
    }
  | {
      readonly type: "workspace";
      readonly sourcePath: string;
      readonly targetPath: string;
      readonly readOnly: boolean;
    };

export interface PublishedPort {
  readonly hostAddress?: string;
  readonly hostPort: number;
  readonly instancePort: number;
  readonly protocol: "tcp" | "udp";
}

export interface SandboxResources {
  readonly memoryBytes?: number;
  readonly sharedMemorySize?: string;
}

export interface SandboxSecurity {
  readonly capabilities: readonly string[];
  readonly nestedContainerRuntime: boolean;
}

export interface SandboxExecSpec {
  readonly command: readonly string[];
  readonly environment?: Readonly<Record<string, string>>;
  readonly workingDirectory?: string;
  readonly user?: string;
}

export interface TerminalSessionOptions {
  readonly attachStdin: boolean;
  readonly allocateTerminal: boolean;
  readonly title?: string;
  readonly forwardSignal?: (signal: NodeJS.Signals) => Promise<boolean>;
}

export interface SandboxInstanceRemoveOptions {
  readonly force: boolean;
}

export interface SandboxLogQuery {
  readonly tail?: number;
}

export interface SandboxLogFollowRequest extends SandboxLogQuery {
  readonly onOutput: (chunk: Buffer) => void;
  readonly onError: (chunk: Buffer) => void;
}

export interface SandboxLogSubscription extends AsyncDisposable {
  readonly completion: Promise<CommandResult>;
  stop(): Promise<void>;
}

export type CommandResult = ProcessResult;

export interface BuilderImage extends SandboxImage {
  readonly tag: string;
}

export interface SandboxImageTransfer {
  readonly architecture: string;
  withExclusiveAccess<T>(
    operation: () => Promise<T>,
    onWait?: () => void,
  ): Promise<T>;
  findImported(
    image: SandboxImage,
    hash?: string,
  ): Promise<SandboxImage | null>;
  buildAndImport(layers: readonly SandboxImageBuildRequest[]): Promise<{
    readonly image: SandboxImage;
    readonly builder: "docker" | "podman" | "vm";
    readonly sources: readonly BuilderImage[];
  }>;
  removeObsolete(image: SandboxImage): Promise<boolean>;
}

export interface SandboxRuntimeSelection {
  readonly imageTransfer?: SandboxImageTransfer;
  readonly runtime: SandboxRuntime;
  readonly imageBuilder: SandboxImageBuilder;
  readonly imageOwnershipKey: string;
}
