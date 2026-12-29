import { ExecError } from "#platform/process/index.js";
import type { RuntimeExecutor } from "../executor.js";
import { parseRuntimeJsonArray } from "../json-parsing.js";
import {
  assertDiskOwner,
  DISK_PROJECT_LABEL,
  isNativeDiskName,
} from "../native-disks.js";
import type { VolumeOperations } from "../volume-contract.js";

function isMissingVolume(error: unknown): boolean {
  return (
    error instanceof ExecError &&
    /no such volume|volume .* not found/iu.test(
      `${error.stderr}\n${error.stdout}\n${error.message}`,
    )
  );
}

export function createDockerVolumeOperations(
  binaryName: "docker" | "podman",
  exec: RuntimeExecutor,
): VolumeOperations {
  const exists = async (name: string, project?: string): Promise<boolean> => {
    try {
      const output = await exec(binaryName, ["volume", "inspect", name]);
      if (isNativeDiskName(name)) {
        const [volume] = parseRuntimeJsonArray<{
          Name: string;
          Labels?: Record<string, string>;
        }>(
          output,
          "Invalid volume inspection JSON.",
          "Invalid volume inspection data.",
        );
        if (volume?.Name !== name)
          throw new Error(`Unexpected volume inspection for ${name}.`);
        assertDiskOwner(name, volume.Labels?.[DISK_PROJECT_LABEL], project);
      }
      return true;
    } catch (error) {
      if (isMissingVolume(error)) return false;
      throw error;
    }
  };
  return {
    exists,
    async create(name, disk) {
      const label = disk?.project
        ? ["--label", `${DISK_PROJECT_LABEL}=${disk.project}`]
        : [];
      await exec(binaryName, ["volume", "create", ...label, name]);
    },
    async listProjectDisks(project) {
      const output = await exec(binaryName, [
        "volume",
        "ls",
        "--quiet",
        "--filter",
        `label=${DISK_PROJECT_LABEL}=${project}`,
      ]);
      return output.trim().split(/\r?\n/u);
    },
    async remove(request) {
      await exec(binaryName, ["volume", "rm", request.name]);
    },
  };
}
