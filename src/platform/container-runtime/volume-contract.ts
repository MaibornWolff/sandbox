import type { SandboxStorageSpec } from "./sandbox-contract.js";

export interface VolumeRemovalRequest {
  readonly name: string;
}

export interface VolumeOperations {
  exists(name: string, project?: string): Promise<boolean>;
  create(name: string, disk?: SandboxStorageSpec["disk"]): Promise<void>;
  listProjectDisks(project: string): Promise<readonly string[]>;
  remove(request: VolumeRemovalRequest): Promise<void>;
}
