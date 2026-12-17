import { createHash } from "node:crypto";
import * as path from "node:path";
import { getHostEnvironment } from "#platform/environment/index.js";
import { generateProjectSlug } from "#shared/text/index.js";

export function projectDiskKey(projectRoot: string): string {
  return createHash("sha256").update(projectRoot).digest("hex");
}

export function getSandboxDataDir(): string {
  return path.join(getHostEnvironment().dataHomeDirectory, "sandbox");
}

export function getGlobalPersistDir(): string {
  return path.join(getSandboxDataDir(), "global");
}

export function getProjectPersistDir(projectPath: string): string {
  return path.join(getSandboxDataDir(), generateProjectSlug(projectPath));
}
