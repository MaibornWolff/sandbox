import type { Config } from "#modules/configuration/index.js";
import type { SandboxNetworkPolicy } from "#platform/container-runtime/index.js";
import type { RepositoryRoots } from "#platform/git/index.js";

export interface SandboxContext {
  config: Config;
  readonly projectTrustHash: string | null;
  readonly hostNetwork: SandboxNetworkPolicy | undefined;
  projectRoot: string;
  repositoryRoots: RepositoryRoots;
}
