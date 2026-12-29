import * as crypto from "node:crypto";
import { readState, writeState } from "#platform/state/index.js";
import {
  detectExistingRuntime,
  detectExistingTools,
  detectNetworkPolicy,
  type FileDefinition,
  getUserFileDefinitions,
  hasExistingConfig,
  type TemplateChoices,
} from "./generated-file-definition.js";
import type { NetworkPolicy } from "./network-policy.js";

interface TemplateHashes {
  [fileId: string]: string;
}

/** @testonly */
export function computeTemplateHashesForDefinitions(
  definitions: readonly FileDefinition[],
  choices: TemplateChoices,
): TemplateHashes {
  const hashes: TemplateHashes = {};
  for (const definition of definitions) {
    const content = definition.getTemplate(choices);
    hashes[definition.id] = crypto
      .createHash("sha256")
      .update(content)
      .digest("hex");
  }
  return hashes;
}

export function computeTemplateHashes(
  choices: TemplateChoices,
  policy: NetworkPolicy,
): TemplateHashes {
  return computeTemplateHashesForDefinitions(
    getUserFileDefinitions(policy),
    choices,
  );
}

/** @lintignore Owner-local persisted hash reader covered by focused tests. */
export function loadStoredTemplateHashes(): TemplateHashes | null {
  const hashes = readState().templateHashes;
  if (hashes == null || typeof hashes !== "object" || Array.isArray(hashes)) {
    return null;
  }
  return hashes as TemplateHashes;
}

export function saveTemplateHashes(hashes: TemplateHashes): void {
  writeState({ templateHashes: hashes });
}

/** @testonly */
export function templateHashesDiffer(
  stored: TemplateHashes | null,
  current: TemplateHashes,
): boolean {
  if (stored === null) return true;
  for (const key of Object.keys(current)) {
    if (stored[key] !== current[key]) return true;
  }
  for (const key of Object.keys(stored)) {
    if (!(key in current)) return true;
  }
  return false;
}

export function saveMatchingTemplateHashes(
  choices: TemplateChoices,
  policy: NetworkPolicy,
): void {
  const definitions = getUserFileDefinitions(policy);
  const stored = detectExistingTools(definitions);
  if (
    stored.hasToolComment &&
    stored.toolIds.length === choices.toolIds.length &&
    choices.toolIds.every((id) => stored.toolIds.includes(id)) &&
    detectNetworkPolicy(definitions) === policy &&
    detectExistingRuntime(definitions) === choices.runtime
  ) {
    saveTemplateHashes(computeTemplateHashes(choices, policy));
  }
}

export function haveTemplatesChanged(): boolean {
  const definitions = getUserFileDefinitions();
  if (!hasExistingConfig(definitions)) return false;
  const policy = detectNetworkPolicy(definitions);
  if (!policy) return true;
  const { toolIds } = detectExistingTools(definitions);
  const choices = { toolIds, runtime: detectExistingRuntime(definitions) };
  return templateHashesDiffer(
    loadStoredTemplateHashes(),
    computeTemplateHashes(choices, policy),
  );
}
