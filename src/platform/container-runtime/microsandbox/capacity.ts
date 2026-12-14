import path from "node:path";
import chalk from "chalk";
import type { Volume } from "microsandbox";
import {
  allocationInfo,
  availableBytes,
  getPathType,
  resolveRealPath,
} from "#platform/filesystem/index.js";
import type { SandboxVmSpec } from "../sandbox-contract.js";

const GiB = 1024 ** 3;
const reserveGiB = 5;

interface SpaceBudget {
  directory: string;
  growth: number;
  available: number;
}

interface Allocation extends SpaceBudget {
  device: number;
}

export function requireSpace(
  { directory, growth, available }: SpaceBudget,
  operation:
    | "VM startup"
    | "VM builder"
    | "image preparation"
    | "image export"
    | "image import",
) {
  const required = reserveGiB * GiB + growth;
  if (
    !Number.isSafeInteger(available) ||
    available < 0 ||
    !Number.isSafeInteger(required) ||
    growth < 0
  ) {
    throw new Error(
      `Cannot verify disk space for Microsandbox ${operation} at ${chalk.dim(directory)}.`,
    );
  }
  if (available >= required) return;

  const missing = Math.ceil(((required - available) / GiB) * 100) / 100;
  const alternative =
    operation === "VM startup"
      ? " or reduce root_disk and container_engine_disk"
      : "";
  throw new Error(
    `Not enough free space for Microsandbox ${operation} at ${chalk.dim(directory)}: ` +
      `${(required / GiB).toFixed(2)} GiB required (including a ${reserveGiB} GiB reserve), ` +
      `${(available / GiB).toFixed(2)} GiB available. Free ${missing.toFixed(2)} GiB more${alternative}.`,
  );
}

export function checkCapacity(
  allocations: readonly Allocation[],
  operation: "VM startup" | "VM builder" = "VM startup",
) {
  const devices = new Map<number, Allocation>();
  for (const entry of allocations) {
    const previous = devices.get(entry.device);
    devices.set(entry.device, {
      ...entry,
      growth: entry.growth + (previous?.growth ?? 0),
      available: Math.min(previous?.available ?? Infinity, entry.available),
    });
  }
  for (const budget of devices.values()) {
    requireSpace(budget, operation);
  }
}
export function allocation(directory: string, growth: number) {
  if (getPathType(directory) !== "directory") {
    throw new Error(`Invalid Microsandbox store: ${directory}`);
  }
  return {
    directory,
    growth,
    device: allocationInfo(directory).device,
    available: availableBytes(directory),
  };
}
export async function preflight(
  root: string,
  vm: SandboxVmSpec,
  existing: Volume | null,
) {
  const volumes = path.dirname(root);
  const home = path.dirname(volumes);
  const sandboxes = path.join(home, "sandboxes");
  const disks = [
    allocation(
      getPathType(sandboxes) === null ? home : sandboxes,
      vm.rootDiskBytes,
    ),
  ];
  if (vm.engines.kinds.length) {
    let directory = volumes;
    let allocated = 0;
    if (existing) {
      directory = path.join(volumes, existing.name);
      if (
        getPathType(directory) !== "directory" ||
        (await resolveRealPath(existing.path)) !== directory
      ) {
        throw new Error("Unverified Microsandbox engine volume path.");
      }
      const file = path.join(directory, "disk.raw");
      if (getPathType(file) !== "file") {
        throw new Error("Unverified Microsandbox engine disk.");
      }
      allocated = allocationInfo(file).allocatedBytes;
    }
    disks.push(
      allocation(directory, Math.max(0, vm.engines.diskBytes - allocated)),
    );
  }
  checkCapacity(disks);
}
