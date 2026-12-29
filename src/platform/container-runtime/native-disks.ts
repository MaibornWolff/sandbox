import chalk from "chalk";

export const DISK_PROJECT_LABEL = "sandbox.disk.project";

// Legacy user-selected volume names always start with "sandbox-".
export function isNativeDiskName(
  name: string,
  scope?: "project" | "global",
): boolean {
  const match = /^sandbox\.disk\.(project|global)\.[0-9a-f]{64}$/u.exec(name);
  return match !== null && (!scope || scope === match[1]);
}

export function assertDiskOwner(
  name: string,
  actual: string | undefined,
  expected: string | undefined,
): void {
  if (actual !== expected) {
    throw new Error(
      `Persistent disk ${chalk.cyan(name)} belongs to a different project or is not managed by Sandbox.`,
    );
  }
}
