export const APPLE_CONTAINER_DNS_MODES = [
  "default",
  "host",
  "host-ipv6",
] as const;

export type AppleContainerDnsMode = (typeof APPLE_CONTAINER_DNS_MODES)[number];

export interface AppleContainerOptions {
  readonly dns: AppleContainerDnsMode;
}

export type SandboxContainerEngine =
  | "docker"
  | "podman"
  | "docker-rootful"
  | "podman-rootful";

export interface MicrosandboxOptions {
  readonly builder: "auto" | "docker" | "podman" | "vm";
  readonly cpus: number;
  readonly memoryBytes: number;
  readonly rootDiskBytes: number;
  readonly persistDiskBytes: number;
  readonly bindMountQuotaBytes: number | "unlimited";
  readonly netStrict: boolean;
  readonly dnsRebindProtection: boolean;
  readonly guestRoot: boolean;
  readonly nestedVirtualization: boolean;
  readonly containerEngines: readonly SandboxContainerEngine[];
  readonly containerEngineDiskBytes: number;
  readonly containerEnginePersist: boolean;
}

export interface ContainerRuntimeOptions {
  microsandbox: MicrosandboxOptions;
  "apple-container": AppleContainerOptions;
}

export const DEFAULT_CONTAINER_RUNTIME_OPTIONS: ContainerRuntimeOptions = {
  "apple-container": { dns: "default" },
  microsandbox: {
    builder: "auto",
    cpus: 4,
    memoryBytes: 4 * 1024 ** 3,
    rootDiskBytes: 16 * 1024 ** 3,
    persistDiskBytes: 20 * 1024 ** 3,
    bindMountQuotaBytes: 128 * 1024 ** 3,
    netStrict: false,
    dnsRebindProtection: false,
    guestRoot: false,
    nestedVirtualization: false,
    containerEngines: [],
    containerEngineDiskBytes: 24 * 1024 ** 3,
    containerEnginePersist: false,
  },
};
