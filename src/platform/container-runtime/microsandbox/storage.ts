import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { LocalContext, Volume } from "microsandbox";
import { getClock } from "#platform/clock/index.js";
import { getHostEnvironment } from "#platform/environment/index.js";
import {
  createTemporaryDirectoryIn,
  getPathType,
  listDirectory,
  removePath,
  renamePath,
  resolveRealPath,
  writeTextFile,
} from "#platform/filesystem/index.js";
import {
  getCurrentPid,
  getProcessIdentityStatus,
} from "#platform/process/index.js";
import type {
  SandboxImage,
  SandboxMount,
  SandboxStorageOperations,
  SandboxStorageSpec,
  SandboxVmSpec,
} from "../sandbox-contract.js";
import { preflight } from "./capacity.js";
import { loadMicrosandbox, vmBuilder } from "./sdk.js";

export const enginePath = "/var/lib/sandbox-engine";
export const MiB = 1024 ** 2;
export function size(bytes: number) {
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes % MiB) {
    throw new Error("Microsandbox sizes must be positive whole MiB.");
  }
  return bytes / MiB;
}
export function bindQuotaMiB(vm: SandboxVmSpec) {
  // Microsandbox 0.8.5 defaults omitted quotas to 4 GiB. Zero forbids growth.
  return vm.bindMountQuotaBytes === "unlimited"
    ? 0xffffffff
    : size(vm.bindMountQuotaBytes);
}
export function owner() {
  const { SANDBOX_HOST_UID: uid, SANDBOX_HOST_GID: gid } =
    getHostEnvironment().variables;
  return {
    uid: uid && gid ? Number(uid) : 1000,
    gid: uid && gid ? Number(gid) : 1000,
  };
}
function hash(value: unknown) {
  return createHash("sha256")
    .update(JSON.stringify(value))
    .digest("hex")
    .slice(0, 40);
}
export function canonicalVm(vm: SandboxVmSpec): SandboxVmSpec {
  const kinds = [...vm.engines.kinds].sort();
  const names = new Set(kinds.map((kind) => kind.split("-")[0]));
  if (
    names.size !== kinds.length ||
    kinds.some(
      (kind) =>
        !/^(docker|podman)(-rootful)?$/u.test(kind) ||
        (!vm.guestRoot && kind.endsWith("-rootful")),
    )
  ) {
    throw new Error(
      "Invalid Microsandbox engine set or missing guest_root permission.",
    );
  }
  if (kinds.length && vm.engines.persistent && !vm.engines.storageKey) {
    throw new Error("Persistent engine storage needs a project and trust key.");
  }
  return { ...vm, engines: { ...vm.engines, kinds } };
}
export function diskName(vm: SandboxVmSpec, mapping = owner()) {
  const { engines, guestRoot, nestedVirtualization } = canonicalVm(vm);
  if (!engines.kinds.length || !engines.persistent) return undefined;
  const identity = [
    engines.storageKey,
    engines.kinds,
    guestRoot,
    mapping,
    "sandbox:100000:65536",
  ];
  if (nestedVirtualization) {
    identity.push("nested-virt");
  }
  return `sb-engine-${hash(identity)}`;
}
function storageId(spec: SandboxStorageSpec) {
  return `sb-data-${hash([spec.scope, spec.key])}`;
}
const marker = "sb.storage";
async function lookup(context: LocalContext, name: string) {
  const { sdk } = await loadMicrosandbox();
  try {
    return await context.volumes.get(name);
  } catch (error) {
    if (error instanceof sdk.VolumeNotFoundError) return null;
    throw error;
  }
}
async function volume(
  context: LocalContext,
  name: string,
  create: boolean,
  bytes?: number,
) {
  let value = await lookup(context, name);
  if (!value && create) {
    const b = context.volumes.builder(name).label(marker, name);
    try {
      value = await (bytes === undefined
        ? b.directory()
        : b.disk().size(size(bytes))
      ).create();
    } catch (error) {
      const { sdk } = await loadMicrosandbox();
      if (!(error instanceof sdk.VolumeAlreadyExistsError)) {
        throw error;
      }
      value = await context.volumes.get(name);
    }
  }
  if (!value) return null;
  const info = await value.info();
  if (
    info.name !== name ||
    info.isDefault ||
    !info.labels.some(([k, v]) => k === marker && v === name) ||
    (bytes === undefined
      ? info.kind !== "dir"
      : info.kind !== "disk" ||
        info.diskFstype !== "ext4" ||
        info.capacityBytes !== bytes)
  ) {
    throw new Error(
      `Unexpected Microsandbox volume owner, type or size: ${name}`,
    );
  }
  return value;
}
export async function catalog(context: LocalContext) {
  const metadata = await volume(context, "sb-runtime-v1", true);
  if (!metadata) {
    throw new Error("Cannot open Microsandbox ownership records.");
  }
  if (
    getPathType(metadata.path) !== "directory" ||
    path.basename(metadata.path) !== metadata.name
  ) {
    throw new Error("Invalid Microsandbox metadata path.");
  }
  return resolveRealPath(metadata.path);
}

function removeDeadLockTokens(current: string) {
  for (const entry of listDirectory(current)) {
    const pid = /^(\d+)-[0-9a-f-]{36}$/u.exec(entry)?.[1];
    if (pid && getProcessIdentityStatus(Number(pid)) === "missing") {
      removePath(path.join(current, entry));
    }
  }
}
function contention(error: unknown) {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOTEMPTY" || error.code === "EEXIST")
  );
}
// Rename can replace an empty lock directory, but not one with a live token.
// Delete only the observed token so a late release cannot unlock a new owner.
export async function lock(
  root: string,
  project?: string,
  onWait?: () => void,
) {
  const current = path.join(
    root,
    project ? `workspace-${hash(project)}` : "launch",
  );
  const contender = createTemporaryDirectoryIn(root, "candidate-");
  const token = `${getCurrentPid()}-${randomUUID()}`;
  const clock = getClock();
  const deadline = clock.now() + 120000;
  try {
    writeTextFile(path.join(contender, token), "");
    while (true) {
      try {
        renamePath(contender, current);
        break;
      } catch (error) {
        if (!contention(error)) {
          throw error;
        }
      }
      removeDeadLockTokens(current);
      if (clock.now() >= deadline) {
        throw new Error("Timed out waiting for Microsandbox startup.");
      }
      onWait?.();
      onWait = undefined;
      await clock.sleep(50);
    }
  } finally {
    removePath(contender);
  }
  return {
    [Symbol.dispose]() {
      removePath(path.join(current, token));
    },
  };
}
export async function prepareDisk(
  context: LocalContext,
  root: string,
  vm: SandboxVmSpec,
) {
  const name = diskName(vm);
  const existing = name
    ? await volume(context, name, false, vm.engines.diskBytes)
    : null;
  await preflight(root, vm, existing);
  if (name && !existing) {
    await volume(context, name, true, vm.engines.diskBytes);
  }
}
export async function checkDisk(
  context: LocalContext,
  vm: SandboxVmSpec,
  mapping: ReturnType<typeof owner>,
) {
  const name = diskName(vm, mapping);
  if (name && !(await volume(context, name, false, vm.engines.diskBytes))) {
    throw new Error(`Missing Microsandbox engine disk: ${name}`);
  }
}
async function directory(context: LocalContext, id: string): Promise<Volume> {
  if (!/^sb-data-[a-f0-9]{40}$/u.test(id)) {
    throw new Error("Invalid Microsandbox storage ID.");
  }
  const dir = await volume(context, id, false);
  if (!dir) {
    throw new Error(`Microsandbox storage not found: ${id}`);
  }
  return dir;
}
export function storageOperations(
  inUse: (id: string) => Promise<boolean>,
): SandboxStorageOperations {
  const find = async (spec: SandboxStorageSpec, create: boolean) => {
    const { context } = await loadMicrosandbox();
    const id = storageId(spec);
    return (await volume(context, id, create)) ? { id } : null;
  };
  return {
    find: (spec) => find(spec, false),
    async ensure(spec) {
      const storage = await find(spec, true);
      if (!storage) {
        throw new Error("Could not allocate Microsandbox storage.");
      }
      return storage;
    },
    async remove({ id }) {
      const { context } = await loadMicrosandbox();
      using _lock = await lock(await catalog(context));
      const dir = await directory(context, id);
      if (await inUse(id)) {
        throw new Error(`Microsandbox storage is in use: ${id}`);
      }
      await dir.destroy();
    },
  };
}

export async function mountSource(context: LocalContext, mount: SandboxMount) {
  if (mount.type === "storage") {
    return path.join(
      await resolveRealPath((await directory(context, mount.storage.id)).path),
      "data",
    );
  }
  const source = mount.sourcePath;
  const type = getPathType(source);
  if (
    !path.isAbsolute(source) ||
    (type !== "file" && type !== "directory") ||
    (await resolveRealPath(source)) !== source
  ) {
    throw new Error(
      `Microsandbox requires an approved canonical file or directory: ${source}`,
    );
  }
  return source;
}

export async function seedVolumes(
  context: LocalContext,
  image: SandboxImage,
  mounts: readonly SandboxMount[],
  resources: SandboxVmSpec,
) {
  // Publish only complete seeds. A failed copy must not look like initialized storage.
  using staging = new DisposableStack();
  const pending = new Map<
    string,
    { source: string; stage: string; target: string }
  >();
  for (const mount of mounts) {
    if (mount.type !== "storage") continue;
    const source = await mountSource(context, mount);
    if (getPathType(source) === "directory") continue;
    if (getPathType(source) !== null || pending.has(source)) {
      throw new Error(`Invalid Microsandbox volume seed: ${source}`);
    }
    const stage = createTemporaryDirectoryIn(path.dirname(source), "seed-");
    staging.defer(() => removePath(stage));
    pending.set(source, { source, stage, target: mount.targetPath });
  }
  if (!pending.size) return;
  const builder = vmBuilder(context, `sb-seed-${randomUUID()}`)
    .image(image.reference)
    .pullPolicy("never")
    .rootDisk(size(resources.rootDiskBytes))
    .memory(256)
    .cpus(1)
    .nestedVirt(false)
    .disableNetwork()
    .ephemeral(true)
    .user("root");
  const args: string[] = [];
  for (const seed of pending.values()) {
    const guest = `/run/sb-seed/${args.length}`;
    builder.volume(guest, (m) =>
      m.bind(seed.stage).quota(bindQuotaMiB(resources)),
    );
    args.push(seed.target, guest);
  }
  await using vm = await builder.create();
  const result = await vm.execWith("/bin/sh", (b) =>
    b.timeoutMilliseconds(60000).args([
      "-ec",
      `while [ "$#" -gt 0 ]; do
         if [ -d "$1" ]; then cp -a --no-preserve=ownership -- "$1/." "$2/"; fi
         shift 2
       done`,
      "seed",
      ...args,
    ]),
  );
  if (!result.success) {
    throw new Error(
      `Microsandbox volume initialization failed: ${result.stderr()}`,
    );
  }
  for (const seed of pending.values()) {
    renamePath(seed.stage, seed.source);
  }
}
