import { getErrorMessage } from "#shared/errors/index.js";
import { readActiveRuntime } from "./files/config-template-writing.js";
import {
  generateUnifiedDiff,
  printColoredDiff,
} from "./files/file-diff-rendering.js";
import {
  applyFile,
  type FilePlan,
  planFiles,
  planHash,
} from "./files/file-plan.js";
import {
  type FileDefinition,
  getUserFileDefinitions,
  type TemplateChoices,
} from "./files/generated-file-definition.js";
import { parseNetworkPolicy } from "./files/network-policy.js";
import { planSupplement } from "./files/supplement.js";

export interface FileDecisions {
  mode: "text" | "json";
  automatic?: boolean;
  preview?: boolean;
  apply?: string;
  overwrite: Set<string>;
  addMissing?: string;
}

interface ReviewOptions extends FileDecisions {
  previous: string[];
  additive: boolean;
  settings?: string;
}

type InitFile = FilePlan & {
  action: "create" | "replace";
  diffBase: "current" | "template";
  baseline: string;
  supplement: ReturnType<typeof planSupplement>;
};

export function reviewInit(
  definitions: FileDefinition[],
  template: TemplateChoices,
  project: boolean,
  options: ReviewOptions,
) {
  const plan = planInit(definitions, template, project, options.previous);
  const changes = plan.filter((file) => file.current !== file.replacement);
  const hash = planHash(plan, options.settings);
  const { apply, overwrite, addMissing, mode } = options;
  if (apply !== undefined && apply !== hash)
    throw new Error("Initialization plan changed. Review it again.");
  if (requiresReview(changes, options)) {
    if (options.preview) showChanges(changes);
    return requestReview(changes, hash, project, Boolean(options.settings));
  }
  validateDecisions(plan, overwrite, addMissing);
  return applyDecisions(plan, overwrite, addMissing, mode === "text");
}

export function canApplyAutomatically(
  files: Pick<InitFile, "action" | "diffBase">[],
  additive: boolean,
) {
  return files.every(
    (file) =>
      file.action === "create" || (additive && file.diffBase === "current"),
  );
}

function requiresReview(changes: InitFile[], options: ReviewOptions) {
  if (options.mode === "json" || options.preview)
    return !options.apply && (changes.length > 0 || Boolean(options.settings));
  return options.automatic && !canApplyAutomatically(changes, options.additive);
}

function showChanges(changes: InitFile[]) {
  for (const file of changes) {
    printColoredDiff(
      generateUnifiedDiff(
        file.current ?? "",
        file.replacement,
        file.path,
        "replacement",
      ),
    );
    if (file.supplement?.additions)
      printColoredDiff(
        generateUnifiedDiff(
          "",
          file.supplement.additions,
          file.path,
          "missing entries",
        ),
      );
  }
}

function previousTemplates(
  plan: FilePlan[],
  definitions: FileDefinition[],
  project: boolean,
  previous: string[],
) {
  const config = plan.find((file) => file.id === "config")?.current ?? "";
  const originals = project
    ? definitions
    : getUserFileDefinitions(parseNetworkPolicy(config) ?? "balanced");
  const choices = { toolIds: previous, runtime: readActiveRuntime(config) };
  return new Map(originals.map((def) => [def.id, def.getTemplate(choices)]));
}

function planInit(
  definitions: FileDefinition[],
  template: TemplateChoices,
  project: boolean,
  previous: string[],
): InitFile[] {
  try {
    const plan = planFiles(definitions, template);
    const baseline = previousTemplates(plan, definitions, project, previous);
    return plan.map((file) => {
      if (file.current === null)
        return {
          ...file,
          action: "create",
          baseline: "",
          diffBase: "current",
          supplement: null,
        };
      const original = baseline.get(file.id);
      if (original === undefined)
        throw new Error(`Missing template for ${file.id}`);
      return {
        ...file,
        action: "replace",
        baseline: original,
        diffBase: file.current === original ? "current" : "template",
        supplement:
          file.id === "config"
            ? planSupplement(file.current, template.toolIds, project)
            : null,
      };
    });
  } catch (error) {
    throw new Error(
      `Failed to write initialization files: ${getErrorMessage(error)}`,
      { cause: error },
    );
  }
}

function describeChange(file: InitFile) {
  const { id, path, action, diffBase, baseline, replacement, supplement } =
    file;
  return {
    id,
    path,
    action,
    diffBase,
    diff: generateUnifiedDiff(
      baseline,
      replacement,
      action === "create" ? "/dev/null" : path,
      path,
    ),
    replacement,
    ...(supplement?.additions && { supplement: supplement.additions }),
  };
}

function validateDecisions(
  plan: InitFile[],
  overwrite: Set<string>,
  addMissing?: string,
) {
  for (const id of overwrite)
    if (!plan.some((file) => file.id === id))
      throw new Error(`Unknown file ID: ${id}`);
  if (addMissing === undefined) return;
  if (overwrite.has(addMissing))
    throw new Error(
      `Cannot overwrite and add missing entries to ${addMissing}.`,
    );
  if (!plan.find((file) => file.id === addMissing)?.supplement)
    throw new Error(
      "--add-missing requires an existing valid config file. Use --add-missing config.",
    );
}

function applyDecisions(
  plan: InitFile[],
  overwrite: Set<string>,
  addMissing: string | undefined,
  textMode: boolean,
) {
  const result = {
    created: [] as string[],
    updated: [] as string[],
    skipped: [] as string[],
    failures: [] as { path: string; error: string }[],
  };
  for (const file of plan) {
    const supplement = file.id === addMissing ? file.supplement : null;
    const target = supplement
      ? { ...file, replacement: supplement.content }
      : file;
    const outcome = applyFile(
      target,
      overwrite.has(file.id) || supplement !== null,
    );
    if (outcome.action === "failed") {
      if (textMode)
        throw new Error(`Failed to write ${file.path}: ${outcome.error}`);
      result.failures.push({ path: file.path, error: outcome.error });
      continue;
    }
    const action = outcome.action === "unchanged" ? "skipped" : outcome.action;
    result[action].push(file.path);
  }
  return result;
}

function reviewContext(changes: InitFile[], settings: boolean) {
  const steps = ["Repeat the same setup options with --apply <hash>."];
  if (changes.length) {
    if (changes.some((file) => file.diffBase === "template"))
      steps.push(
        "For diffBase template, the diff excludes local edits. Compare it with the local file before applying changes manually.",
      );
    const ids = changes.map((file) => file.id).join(",");
    steps.push(
      `Use --overwrite ${ids} for all listed files or omit IDs to skip files.`,
    );
    if (changes.some((file) => file.supplement?.additions))
      steps.push(
        "To preserve custom config entries, use --add-missing config instead of overwriting config.",
      );
  }
  if (settings)
    steps.push(
      "Approval applies the requested agent settings even if you skip all files.",
    );
  return steps.join(" ");
}

function requestReview(
  changes: InitFile[],
  hash: string,
  project: boolean,
  settings: boolean,
) {
  const scope: "project" | "user" = project ? "project" : "user";
  return {
    type: "selection" as const,
    id: "init-files" as const,
    scope,
    message: settings
      ? "Review agent settings and any file changes"
      : "Choose files to create or replace",
    context: reviewContext(changes, settings),
    default: [],
    hash,
    files: changes.map(describeChange),
  };
}
