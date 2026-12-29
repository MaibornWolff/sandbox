import { NETWORK_POLICIES } from "./files/network-policy.js";

export interface InitOptions {
  configOnly?: boolean;
  skipFiles?: boolean;
  copySettings?: string[];
  skipPermissions?: string[];
  overwriteSettings?: boolean;
  networkPreset?: string;
  review?: boolean;
  apply?: string;
  overwrite?: string | true;
  addMissing?: string | true;
  project?: boolean;
  tools?: string[];
  runtime?: string;
}

export function parseNetworkPreset({ project, networkPreset }: InitOptions) {
  if (networkPreset === undefined) return undefined;
  if (project)
    throw new Error("--network-preset cannot be used with --project");
  const policy = NETWORK_POLICIES.find((name) => name === networkPreset);
  if (!policy)
    throw new Error(
      `Unknown network preset: ${networkPreset}. Choose ${NETWORK_POLICIES.join(" or ")}.`,
    );
  return policy;
}

export function hasSettings(options: InitOptions) {
  return Boolean(
    options.copySettings ||
      options.skipPermissions ||
      options.overwriteSettings,
  );
}

export function validateScope(options: InitOptions) {
  if (options.configOnly && (!options.project || options.tools))
    throw new Error("Use --config-only with --project and without --tools.");
  if (hasSettings(options) && (options.project || !options.tools))
    throw new Error(
      "Agent settings require user-level --tools without --project.",
    );
}
