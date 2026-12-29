import * as path from "node:path";
import chalk from "chalk";
import {
  createFile as createFileUtil,
  createTemporaryDirectory,
  type FileResult,
  pathExists,
  readTextFile,
  removePath,
  writeTextFile,
} from "#platform/filesystem/index.js";
import {
  getAvailableDiffEditors,
  getEditorDiffCommand,
  openDiffInEditor,
  promptSelectionConfirmation,
  selectOne,
  writeStandardOutput,
} from "#platform/terminal/index.js";
import {
  generateUnifiedDiff,
  printColoredDiff,
} from "./file-diff-rendering.js";
import type {
  FileDefinition,
  TemplateChoices,
} from "./generated-file-definition.js";
import { planSupplement } from "./supplement.js";

/**
 * Throw if a file write returned an error.
 */
function assertFileWritten(result: FileResult): void {
  if (result.error) {
    throw new Error(`Failed to write ${result.path}: ${result.error}`);
  }
}

type InitScope = "user" | "project";

interface FileUpdateResult {
  name: string;
  path: string;
  action: "created" | "updated" | "up-to-date" | "skipped";
}

/**
 * Write content to a temp file and return its path.
 * @testonly
 */
export function writeTempFile(name: string, content: string): string {
  const tmpDir = createTemporaryDirectory("sandbox-update-");
  const tmpPath = path.join(tmpDir, name.replace(/\//g, "-"));
  writeTextFile(tmpPath, content);
  return tmpPath;
}

/**
 * Clean up a temp file and its parent directory.
 * @testonly
 */
export function cleanupTempFile(tmpPath: string): void {
  try {
    removePath(path.dirname(tmpPath));
  } catch {
    // Ignore cleanup errors
  }
}

/**
 * Display a visual separator for a file section.
 * @testonly
 */
export function displayFileSeparator(name: string): void {
  const line = "─".repeat(50);
  writeStandardOutput(
    `${chalk.dim("──")} ${chalk.bold(name)} ${chalk.dim(line)}`,
  );
  writeStandardOutput();
}

/**
 * Prompt user for what to do with a changed file.
 */
async function promptUpdateAction(
  fileName: string,
  scope: InitScope | undefined,
  canSupplement: boolean,
): Promise<string> {
  const diffEditors = await getAvailableDiffEditors();

  const choices: Array<{ name: string; value: string }> = [];

  for (const editor of diffEditors) {
    const diffCmd = getEditorDiffCommand(editor.command);
    const cmdPreview = diffCmd ? `${editor.command} -d` : editor.command;
    choices.push({
      name: `Open diff in ${editor.name} ${chalk.dim(`(${cmdPreview})`)}`,
      value: editor.command,
    });
  }

  choices.push({ name: "Overwrite", value: "overwrite" });
  if (canSupplement) {
    choices.push({ name: "Add missing entries", value: "supplement" });
  }
  choices.push({ name: "Skip", value: "skip" });

  return selectOne({
    message: `Do you want to update ${fileName}?`,
    default: scope ? "overwrite" : undefined,
    choices,
  });
}

async function reviewSupplement(current: string, supplemented: string) {
  printColoredDiff(
    generateUnifiedDiff(current, supplemented, "current", "missing entries"),
  );
  return promptSelectionConfirmation({
    message:
      "Add these entries and keep all existing settings and permissions?",
    default: false,
  });
}

async function editDiff(
  name: string,
  file: string,
  content: string,
  editor: string,
) {
  const ext = path.extname(name);
  const base = ext ? name.slice(0, -ext.length) : name;
  const tmpPath = writeTempFile(`${base}.updated${ext}`, content);
  let blocked = true;
  try {
    blocked = await openDiffInEditor(file, tmpPath, editor);
  } finally {
    // Non-blocking editors may still need the diff after the launcher exits.
    if (blocked) cleanupTempFile(tmpPath);
  }
}

function createMissingFile(file: string, content: string) {
  const created = createFileUtil(file, content);
  assertFileWritten(created);
  if (created.skipped) throw new Error(`File appeared during setup: ${file}`);
  writeStandardOutput(`${chalk.green("✓")} Created ${chalk.dim(file)}`);
}

function missingEntries(
  scope: InitScope | undefined,
  id: string,
  existing: string,
  toolIds: readonly string[],
) {
  if (!scope || id !== "config") return undefined;
  const plan = planSupplement(existing, toolIds, scope === "project");
  return plan?.additions ? plan.content : undefined;
}

/** @testonly */
export async function processFileUpdate(
  def: FileDefinition,
  choices: TemplateChoices,
  requestedAction?: string,
  scope?: InitScope,
): Promise<FileUpdateResult> {
  const {
    path: existingPath,
    current: existingContent,
    replacement: newContent,
  } = planFile(def, choices, (file) =>
    pathExists(file) ? readTextFile(file) : null,
  );
  const result = { name: def.name, path: existingPath };
  if (existingContent === null) {
    createMissingFile(existingPath, newContent);
    return { ...result, action: "created" };
  }

  if (existingContent === newContent) {
    writeStandardOutput(`  ${chalk.green("✓")} Already up to date.`);
    writeStandardOutput();
    return { ...result, action: "up-to-date" };
  }

  printColoredDiff(generateUnifiedDiff(existingContent, newContent));
  writeStandardOutput();
  const supplement = missingEntries(
    scope,
    def.id,
    existingContent,
    choices.toolIds,
  );
  const action =
    requestedAction ??
    (await promptUpdateAction(def.name, scope, supplement !== undefined));
  if (action === "skip") {
    writeStandardOutput(chalk.dim("  Skipped."));
    return { ...result, action: "skipped" };
  }
  if (action !== "overwrite" && action !== "supplement") {
    await editDiff(def.name, existingPath, newContent, action);
    return {
      ...result,
      action:
        readTextFile(existingPath) === existingContent ? "skipped" : "updated",
    };
  }

  let content = newContent;
  if (action === "supplement") {
    if (
      supplement === undefined ||
      !(await reviewSupplement(existingContent, supplement))
    ) {
      return { ...result, action: "skipped" };
    }
    content = supplement;
  }
  if (scope && readTextFile(existingPath) !== existingContent) {
    throw new Error(`File changed since review: ${existingPath}`);
  }
  assertFileWritten(createFileUtil(existingPath, content, { force: true }));
  writeStandardOutput(`${chalk.green("✓")} Updated ${def.name}`);
  writeStandardOutput();
  return { ...result, action: "updated" };
}

export async function processFileUpdates(
  definitions: FileDefinition[],
  choices: TemplateChoices,
  scope?: InitScope,
): Promise<FileUpdateResult[]> {
  const anyExists = definitions.some((def) => pathExists(def.getPath()));

  writeStandardOutput(chalk.bold("Configuration files:\n"));

  const results: FileUpdateResult[] = [];
  for (const def of definitions) {
    if (anyExists) displayFileSeparator(def.name);
    results.push(await processFileUpdate(def, choices, undefined, scope));
  }
  return results;
}

export function planFileCreation(
  def: FileDefinition,
  choices: TemplateChoices,
) {
  const path = def.getPath();
  const content = def.getTemplate(choices);
  return {
    path,
    apply(mode: "overwrite" | "create-only") {
      const force = mode === "overwrite";
      const result = createFileUtil(path, content, { force });
      if (force) assertFileWritten(result);
      else if (result.error) throw new Error(result.error);
      return !result.skipped;
    },
  };
}

export function planFile(
  def: FileDefinition,
  choices: TemplateChoices,
  read: (file: string) => string | null,
) {
  const path = def.getPath();
  const current = read(path);
  const replacement = def.getTemplate(choices);
  return { id: def.id, path, current, replacement };
}
