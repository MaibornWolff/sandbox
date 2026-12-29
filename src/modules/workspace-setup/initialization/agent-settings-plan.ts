import { createHash, type Hash } from "node:crypto";
import path from "node:path";
import { getSandboxSettings } from "#modules/sandbox-settings/index.js";
import { getHostEnvironment } from "#platform/environment/index.js";
import {
  ensureDirectory,
  fileSizeBytes,
  getPathModifiedTime,
  getPathType,
  readSymbolicLinkSync,
  readTextFile,
  realPathOrSelf,
  writeTextFile,
} from "#platform/filesystem/index.js";
import { renderBypassSettings } from "../agent-config-bypass.js";
import {
  type AgentConfigDef,
  getAgentConfigDefs,
} from "../agent-config-catalog.js";
import {
  copyPath,
  detectExistingAgentConfigs,
  listCopyEntries,
} from "../agent-config-copying.js";
import type { InitOptions } from "../init-options.js";
import { TOOL_REGISTRY } from "../tools/tool-registry.js";
import { ensureSettingsGitignore } from "./settings-gitignore.js";

type AgentSettingsOptions = Pick<
  InitOptions,
  "copySettings" | "skipPermissions" | "overwriteSettings"
>;

function selectedAgent(id: string, toolIds: string[]) {
  const name = TOOL_REGISTRY.find((tool) => tool.id === id)?.agentConfigId;
  const def = getAgentConfigDefs().find((agent) => agent.name === name);
  if (!def) throw new Error(`Unknown agent settings ID: ${id}`);
  if (!toolIds.includes(id))
    throw new Error(`Select ${id} before configuring its settings.`);
  return def;
}

function checkTarget(target: string, expected: "directory" | "file") {
  const type = getPathType(target);
  if (type !== null && type !== expected) {
    throw new Error(
      `Expected a regular ${expected} at ${target}, found ${type}.`,
    );
  }
  return type !== null;
}

function checkParents(root: string, target: string) {
  const parent = path.dirname(target);
  if (parent === root) return;
  checkParents(root, parent);
  checkTarget(parent, "directory");
}

function reviewEntry(
  hash: Hash,
  source: string | undefined,
  target: string,
): boolean {
  const sourceType = source ? getPathType(source) : "file";
  if (!sourceType || sourceType === "other")
    throw new Error(`Invalid settings source: ${source}`);
  const directory = sourceType === "directory";
  const exists = checkTarget(target, directory ? "directory" : "file");
  hash.update(JSON.stringify([source, sourceType, target, exists]));
  if (source && directory) {
    for (const name of listCopyEntries(source).sort()) {
      reviewEntry(hash, path.join(source, name), path.join(target, name));
    }
  } else {
    if (source) hash.update(JSON.stringify(fileMetadata(source)));
    if (exists) hash.update(JSON.stringify(fileMetadata(target)));
  }
  return exists;
}

function fileMetadata(file: string) {
  if (getPathType(file) === "symbolic-link") return readSymbolicLinkSync(file);
  return [fileSizeBytes(file), getPathModifiedTime(file)];
}

function prepareBypass(def: AgentConfigDef, target: string, source?: string) {
  if (!def.addBypassSettings)
    throw new Error(`${def.name} does not support --skip-permissions.`);
  const input = source ?? target;
  try {
    const content = getPathType(input) ? readTextFile(input) : undefined;
    return renderBypassSettings(target, def.addBypassSettings, content);
  } catch {
    throw new Error(
      `Cannot enable --skip-permissions for ${def.name} in ${input}. Check the settings file format.`,
    );
  }
}

interface SettingsReview {
  hash: Hash;
  writes: (() => void)[];
  home: string;
  root: string;
  overwriteSettings: boolean;
}

function preparePath(
  review: SettingsReview,
  relative: string,
  source: string | undefined,
  bypass: AgentConfigDef | undefined,
) {
  const { root, home, hash, writes } = review;
  const target = path.resolve(root, relative);
  checkParents(root, target);
  const exists = reviewEntry(hash, source && realPathOrSelf(source), target);
  if (exists && !review.overwriteSettings) {
    throw new Error(
      `Settings already exist at ${target}. Use --overwrite-settings to update them.`,
    );
  }
  if (bypass) {
    const output = prepareBypass(bypass, target, source);
    hash.update(output);
    writes.push(() => {
      ensureDirectory(path.dirname(target));
      writeTextFile(target, output);
    });
  } else if (source) {
    writes.push(() => copyPath(source, home, root));
  }
  return exists;
}

function preparePaths(
  review: SettingsReview,
  def: AgentConfigDef,
  copies: string[],
  skipPermissions: boolean,
) {
  const paths = new Set(copies);
  const settings = skipPermissions ? def.settingsFile : null;
  if (settings) paths.add(settings);
  let overwrite = false;
  for (const relative of paths) {
    const source = copies.includes(relative)
      ? path.join(review.home, relative)
      : undefined;
    const bypass = relative === settings ? def : undefined;
    if (preparePath(review, relative, source, bypass)) overwrite = true;
  }
  return overwrite;
}

function prepareSettings(toolIds: string[], options: AgentSettingsOptions) {
  const copyIds = new Set(options.copySettings);
  const skipIds = new Set(options.skipPermissions);
  const ids = new Set([...copyIds, ...skipIds]);
  if (!ids.size)
    throw new Error(
      "Specify an agent with --copy-settings or --skip-permissions.",
    );
  const home = getHostEnvironment().homeDirectory;
  const root = path.resolve(getSandboxSettings().getHostDirectory());
  checkTarget(root, "directory");
  checkTarget(path.join(root, ".gitignore"), "file");
  const detected = copyIds.size ? detectExistingAgentConfigs() : [];
  const overwriteSettings = options.overwriteSettings === true;
  const hash = createHash("sha256").update(
    JSON.stringify({ overwriteSettings }),
  );
  const writes: (() => void)[] = [];
  const actions = [...ids].map((id) => {
    const def = selectedAgent(id, toolIds);
    const copy = copyIds.has(id);
    const skipPermissions = skipIds.has(id);
    const config = copy
      ? detected.find((item) => item.name === def.name)
      : undefined;
    if (copy && !config) throw new Error(`No host settings found for ${id}.`);
    if (skipPermissions && !def.settingsFile)
      throw new Error(`${id} does not support --skip-permissions.`);
    const overwrite = preparePaths(
      { hash, writes, home, root, overwriteSettings },
      def,
      config?.relativePaths ?? [],
      skipPermissions,
    );
    return { id, copy, skipPermissions, overwrite };
  });
  const fingerprint = hash.update(JSON.stringify(actions)).digest("hex");
  return { actions, fingerprint, writes };
}

export function planAgentSettings(
  toolIds: string[],
  options: AgentSettingsOptions,
) {
  const { actions, fingerprint } = prepareSettings(toolIds, options);
  return {
    actions,
    fingerprint,
    apply() {
      const current = prepareSettings(toolIds, options);
      if (current.fingerprint !== fingerprint)
        throw new Error("Agent settings changed since review.");
      ensureSettingsGitignore();
      for (const write of current.writes) write();
    },
  };
}
