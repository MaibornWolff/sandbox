import { createHash } from "node:crypto";
import path from "node:path";
import {
  createFile,
  getPathType,
  readTextFile,
  realPathOrSelf,
} from "#platform/filesystem/index.js";
import { getErrorMessage } from "#shared/errors/index.js";
import { planFile } from "./file-updating.js";
import type {
  FileDefinition,
  TemplateChoices,
} from "./generated-file-definition.js";

export function existingTarget(file: string) {
  const type = getPathType(file);
  if (type === null) return false;
  if (type !== "file") throw new Error(`Not a regular file: ${file}`);
  return true;
}

function readTarget(file: string) {
  return existingTarget(file) ? readTextFile(file) : null;
}

export function planFiles(
  definitions: FileDefinition[],
  choices: TemplateChoices,
) {
  return definitions.map((def) => {
    const plan = planFile(def, choices, readTarget);
    return { ...plan, parent: realPathOrSelf(path.dirname(plan.path)) };
  });
}

export type FilePlan = ReturnType<typeof planFiles>[number];

export function planHash(plan: FilePlan[], settings?: string) {
  const hash = createHash("sha256").update(JSON.stringify(plan));
  if (settings) hash.update(settings);
  return hash.digest("hex");
}

function writeFile(plan: FilePlan, selected: boolean) {
  const { id, path: file, current, replacement, parent } = plan;
  if (current === replacement)
    return { id, path: file, action: "unchanged" as const };
  if (!selected) return { id, path: file, action: "skipped" as const };
  if (
    parent !== realPathOrSelf(path.dirname(file)) ||
    readTarget(file) !== current
  )
    throw new Error(`File changed since review: ${file}`);
  const result = createFile(file, replacement, { force: current !== null });
  if (result.error || result.skipped)
    return {
      id,
      path: file,
      action: "failed" as const,
      error: result.error ?? "File appeared since review.",
    };
  return {
    id,
    path: file,
    action: result.created ? "created" : "updated",
  } as const;
}

export function applyFile(file: FilePlan, selected: boolean) {
  try {
    return writeFile(file, selected);
  } catch (error) {
    return {
      id: file.id,
      path: file.path,
      action: "failed" as const,
      error: getErrorMessage(error),
    };
  }
}
