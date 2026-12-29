import { getErrorMessage } from "#shared/errors/index.js";
import {
  applyFile,
  type FilePlan,
  planFiles,
  planHash,
} from "./files/file-plan.js";
import type {
  FileDefinition,
  TemplateChoices,
} from "./files/generated-file-definition.js";
import { planSupplement } from "./files/supplement.js";

interface ReviewOptions {
  apply?: string;
  overwrite?: string;
  addMissing?: string;
}

type InitFile = FilePlan & { supplement: ReturnType<typeof planSupplement> };

export function reviewInit(
  definitions: FileDefinition[],
  template: TemplateChoices,
  project: boolean,
  options: ReviewOptions,
  interactiveText: boolean,
) {
  const plan = planInit(definitions, template, project);
  const changes = plan.filter((file) => file.current !== file.replacement);
  const hash = planHash(plan);
  const decided =
    options.overwrite !== undefined || options.addMissing !== undefined;
  if (options.apply !== undefined && options.apply !== hash)
    throw new Error("Initialization plan changed. Review it again.");
  const needsReview = interactiveText
    ? !decided && changes.some((file) => file.current !== null)
    : !options.apply && changes.length > 0;
  if (needsReview)
    return requestReview(changes, hash, project, interactiveText);
  const autoCreate = interactiveText && !decided;
  const overwrite =
    autoCreate || (interactiveText && options.overwrite === "*")
      ? new Set(plan.map((file) => file.id))
      : new Set(options.overwrite?.split(","));
  validateDecisions(plan, overwrite, options.addMissing);
  return applyDecisions(plan, overwrite, options.addMissing, interactiveText);
}

function planInit(
  definitions: FileDefinition[],
  template: TemplateChoices,
  project: boolean,
): InitFile[] {
  try {
    return planFiles(definitions, template).map((file) => ({
      ...file,
      supplement:
        file.id === "config" && file.current !== null
          ? planSupplement(file.current, template.toolIds, project)
          : null,
    }));
  } catch (error) {
    throw new Error(
      `Failed to write initialization files: ${getErrorMessage(error)}`,
      { cause: error },
    );
  }
}

function describeChange({ id, path, replacement, supplement }: InitFile) {
  return {
    id,
    path,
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
  interactiveText: boolean,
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
      if (interactiveText)
        throw new Error(`Failed to write ${file.path}: ${outcome.error}`);
      result.failures.push({ path: file.path, error: outcome.error });
      continue;
    }
    const action = outcome.action === "unchanged" ? "skipped" : outcome.action;
    result[action].push(file.path);
  }
  return result;
}

function requestReview(
  changes: InitFile[],
  hash: string,
  project: boolean,
  interactiveText: boolean,
) {
  const scope: "project" | "user" = project ? "project" : "user";
  return {
    type: "selection" as const,
    id: "init-files" as const,
    scope,
    message: "Choose files to create or update",
    context: interactiveText
      ? "Use --overwrite to regenerate files or --add-missing to add tool requirements to the existing config."
      : "Retry with --apply <hash> and --overwrite <ids> or --add-missing config. Omitted files are skipped.",
    default: [],
    hash,
    files: changes.map(describeChange),
  };
}
