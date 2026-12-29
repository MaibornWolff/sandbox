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
  addTools?: string[];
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
  if (options.addTools && (options.tools || options.configOnly))
    throw new Error("Use --add-tools without --tools or --config-only.");
  if (options.addTools?.includes(""))
    throw new Error("Specify tool IDs with --add-tools.");
  if (options.configOnly && (!options.project || options.tools))
    throw new Error("Use --config-only with --project and without --tools.");
  if (
    hasSettings(options) &&
    (options.project || (!options.tools && !options.addTools))
  )
    throw new Error(
      "Agent settings require user-level --tools or --add-tools without --project.",
    );
}
