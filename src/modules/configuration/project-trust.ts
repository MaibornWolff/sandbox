import * as crypto from "node:crypto";
import * as path from "node:path";
import chalk from "chalk";
import { getHostEnvironment } from "#platform/environment/index.js";
import {
  ensureDirectory,
  listTextFilesRecursively,
  pathExists,
  readTextFile,
  type TextFileEntry,
  writeTextFile,
} from "#platform/filesystem/index.js";
import { getLogger } from "#platform/logging/index.js";
import { getErrorMessage } from "#shared/errors/index.js";
import type { TrustStore } from "./config.js";
import { getProjectConfigPath } from "./config-paths.js";
import {
  type ProjectConfirmation,
  type ReviewSnapshot,
  reviewChanges,
  reviewPermissions,
} from "./project-review.js";
import type { TomlConfig } from "./toml-config-schema.js";

export type TrustReason =
  | "no-config"
  | "trusted"
  | "no-entry"
  | "hash-mismatch";

interface ProjectTrustOptions {
  readonly entries?: readonly TextFileEntry[] | null;
  readonly config?: TomlConfig | null;
  readonly projectRoot: string;
  readonly sandboxDir: string;
  readonly storePath: string;
  readonly mounts: readonly string[];
}

interface ProjectTrust {
  readonly hash: string | null;
  readonly confirmation: ProjectConfirmation | null;
  readonly trusted: boolean;
  readonly reason: TrustReason;
  approve(trustedAt: string, currentMounts: readonly string[]): void;
}

/** @testonly */
export function getTrustStorePath(): string {
  const environment = getHostEnvironment();
  const sandboxConfigDirectory =
    environment.variables.SANDBOX_CONFIG_DIR ??
    path.join(environment.configHomeDirectory, "sandbox");
  return path.join(sandboxConfigDirectory, "trusted-projects.json");
}

/** @testonly */
export function loadTrustStore(storePath: string): TrustStore {
  if (!pathExists(storePath)) return { version: 1, projects: {} };
  try {
    const parsed: unknown = JSON.parse(readTextFile(storePath));
    if (parsed && typeof parsed === "object" && "projects" in parsed) {
      return parsed as TrustStore;
    }
  } catch (error) {
    getLogger().warn(
      `Ignoring corrupt trust store ${chalk.dim(storePath)}: ${getErrorMessage(error)}`,
    );
  }
  return { version: 1, projects: {} };
}

/** @testonly */
export function saveTrustStore(store: TrustStore, storePath: string): void {
  ensureDirectory(path.dirname(storePath));
  writeTextFile(storePath, JSON.stringify(store, null, 2));
}

/** @testonly */
export function computeDirectoryHash(dirPath: string): string {
  return directoryHash(listTextFilesRecursively(dirPath));
}

function directoryHash(entries: readonly TextFileEntry[]) {
  const files = [...entries].sort((first, second) =>
    first.relativePath.localeCompare(second.relativePath),
  );
  const hash = crypto.createHash("sha256");
  for (const file of files) {
    hash.update(file.relativePath);
    hash.update("\0");
    hash.update(file.content);
  }
  return hash.digest("hex");
}

function getTrustReason(
  entry: TrustStore["projects"][string] | undefined,
  hash: string | null,
): TrustReason {
  if (hash === null) return "no-config";
  if (!entry) return "no-entry";
  return entry.hash === hash ? "trusted" : "hash-mismatch";
}

export function readProjectFiles(directory: string) {
  if (!pathExists(directory)) return null;
  return listTextFilesRecursively(directory);
}

function computeProjectTrustHash(
  entries: readonly TextFileEntry[] | null,
  mounts: readonly string[],
) {
  if (entries === null) return null;
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([directoryHash(entries), mounts]))
    .digest("hex");
}

export function inspectProjectTrust(
  options: ProjectTrustOptions,
): ProjectTrust {
  const { entries = readProjectFiles(options.sandboxDir) } = options;
  const hash = computeProjectTrustHash(entries, options.mounts);
  const files = Object.fromEntries(
    (entries ?? []).map((file) => [
      file.relativePath,
      crypto.createHash("sha256").update(file.content).digest("hex"),
    ]),
  );
  const snapshot: ReviewSnapshot = {
    version: 1,
    files,
    permissions: reviewPermissions(options.config ?? {}, options.mounts, files),
  };
  const entry = hash
    ? loadTrustStore(options.storePath).projects[options.projectRoot]
    : undefined;
  const reason = getTrustReason(entry, hash);
  return {
    hash,
    confirmation: createConfirmation(
      options,
      reason,
      hash,
      snapshot,
      entry?.snapshot,
    ),
    trusted: reason === "trusted" || reason === "no-config",
    reason,
    approve(trustedAt, currentMounts) {
      if (
        computeProjectTrustHash(
          readProjectFiles(options.sandboxDir),
          currentMounts,
        ) !== hash
      ) {
        throw new Error(
          "Project configuration or mount access changed during approval. Run the command again to review it.",
        );
      }
      if (hash === null) return;
      const store = loadTrustStore(options.storePath);
      store.projects[options.projectRoot] = { hash, trustedAt, snapshot };
      saveTrustStore(store, options.storePath);
    },
  };
}

function createConfirmation(
  options: ProjectTrustOptions,
  reason: TrustReason,
  hash: string | null,
  snapshot: ReviewSnapshot,
  previous: unknown,
): ProjectConfirmation | null {
  if (hash === null || reason === "trusted" || reason === "no-config")
    return null;
  return {
    schemaVersion: 1,
    type: "confirmation",
    id: "project-trust",
    reason,
    message: "Trust this project configuration?",
    context:
      "Review all files in .sandbox, including scripts and Dockerfiles. Approval covers the entire directory and resolved mounts.",
    directory: options.sandboxDir,
    configFile: options.config
      ? getProjectConfigPath(options.projectRoot)
      : null,
    hash,
    default: false,
    permissions: snapshot.permissions,
    changes: reviewChanges(previous, snapshot),
  };
}
