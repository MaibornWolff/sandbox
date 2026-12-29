import { createHash } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { LocalContext, Sandbox, SandboxBuilder } from "microsandbox";
import {
  createTemporaryDirectoryIn,
  getPathType,
  readTextFile,
  removePath,
  renamePath,
  writeTextFile,
} from "#platform/filesystem/index.js";
import type { RuntimeExecutor } from "../executor.js";
import type {
  SandboxInstanceDetails,
  SandboxInstanceSpec,
  SandboxMount,
  SandboxVmSpec,
} from "../sandbox-contract.js";
import { configureNetwork, networkPolicy, verifyNetwork } from "./policy.js";
import { vmBuilder } from "./sdk.js";
import {
  bindQuotaMiB,
  canonicalVm,
  checkDisk,
  checkPersistentDisks,
  diskName,
  enginePath,
  MiB,
  mountSource,
  owner,
  persistentDiskId,
  persistentDisks,
  size,
} from "./storage.js";

export const managed = "sb.managed";

export const logFile = "/run/sb-supervisor.log";

const statusFile = "/run/sb-supervisor.status";

const supervisor = "/usr/local/bin/sandbox-container-tools";

// SDK logs combine exec sessions. Keep init output separate and retain PID 1.
const init =
  'set -e; umask 077; : > /run/sb-supervisor.log; umask 022; exec "$@" >> /run/sb-supervisor.log 2>&1';

export function initArgs(vm: SandboxVmSpec, foreground = false) {
  return [
    "-c",
    foreground ? init : `unset SANDBOX_SUPERVISOR_STATUS; ${init}`,
    "sandbox-init",
    supervisor,
    "microsandbox-entrypoint",
    vm.engines.kinds.join("-") || "none",
    ...(vm.guestRoot ? ["--guest-root"] : []),
  ];
}

export function validate(spec: SandboxInstanceSpec) {
  if (
    !spec.vm ||
    !spec.init ||
    !spec.removeOnExit ||
    spec.security.capabilities.length ||
    spec.security.nestedContainerRuntime ||
    spec.resources.memoryBytes !== undefined ||
    !spec.name ||
    Object.hasOwn(spec.environment, "SANDBOX_SUPERVISOR_STATUS")
  ) {
    throw new Error(
      "Microsandbox requires ephemeral VM init and VM resources without container security options.",
    );
  }
  if (
    !/^sha256:[a-f0-9]{64}$/u.test(spec.image.digest) ||
    !/^localhost\/sandbox-msb:[a-z0-9-]+$/u.test(spec.image.reference)
  ) {
    throw new Error("Expected a verified local Microsandbox image.");
  }
  const vm = canonicalVm(spec.vm);
  networkPolicy(vm.network, spec.ports);
  size(vm.memoryBytes);
  size(vm.rootDiskBytes);
  if (vm.engines.kinds.length) {
    size(vm.engines.diskBytes);
  }
  validateMounts(spec.mounts);
  validateEndpoints(vm);
  return vm;
}

function validateDiskTargets(mounts: readonly SandboxMount[]) {
  for (const target of persistentDisks(mounts).values()) {
    if (
      /^\/(?:etc|usr|bin|sbin|lib\d*|proc|sys|dev|run|root|boot|var\/run|tmp\/sandbox-sessions)(?:\/|$)/u.test(
        target,
      ) ||
      target === "/tmp"
    ) {
      throw new Error(`Unsafe Microsandbox disk target: ${target}`);
    }
  }
}

function validateMounts(mounts: readonly SandboxMount[]) {
  const targets = new Set<string>();
  validateDiskTargets(mounts);
  for (const { targetPath } of mounts) {
    const target = targetPath.replace(/^\/var\/run(?=\/|$)/u, "/run");
    if (
      !target.startsWith("/") ||
      target.endsWith("/") ||
      path.posix.normalize(target) !== target ||
      targets.has(target) ||
      [enginePath, "/run/sandbox-engine", logFile, statusFile, "/dev/shm"].some(
        (p) =>
          target === "/" ||
          target === p ||
          target.startsWith(`${p}/`) ||
          p.startsWith(`${target}/`),
      )
    ) {
      throw new Error(`Invalid or reserved Microsandbox mount: ${target}`);
    }
    targets.add(target);
  }
}

function validateEndpoints(vm: SandboxVmSpec) {
  for (const { socketPath, guestPort } of vm.hostEndpoints) {
    if (
      !path.isAbsolute(socketPath) ||
      Buffer.byteLength(socketPath) > 103 ||
      !Number.isInteger(guestPort) ||
      guestPort < 1024 ||
      guestPort > 4294967294
    ) {
      throw new Error(
        "Microsandbox needs a short absolute VSock socket path and an unreserved guest port.",
      );
    }
  }
}

function sharedMemory(value: string | undefined) {
  if (value === undefined) return undefined;
  const m = /^(\d+)([kmg]?)i?b?$/iu.exec(value);
  if (!m) {
    throw new Error("Invalid Microsandbox shared memory size.");
  }
  return size(
    Number(m[1]) *
      1024 ** ["", "k", "m", "g"].indexOf((m[2] ?? "").toLowerCase()),
  );
}

function labels(plan: Launch) {
  return {
    [managed]: "v1",
    "sb.alias": plan.name,
    ...Object.fromEntries(
      Object.entries(plan.labels).map(([k, v]) => [`sb.label.${k}`, v]),
    ),
  };
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export async function planLaunch(
  context: LocalContext,
  spec: SandboxInstanceSpec,
  vm: SandboxVmSpec,
  physicalName: string,
  status?: string,
) {
  await checkPersistentDisks(context, persistentDisks(spec.mounts).keys());
  const mounts = await Promise.all(
    spec.mounts.map(async (mount) => {
      const source =
        persistentDiskId(mount) ?? (await mountSource(context, mount));
      const mirror =
        mount.type === "workspace" &&
        !mount.readOnly &&
        source === spec.labels["sandbox.project-dir"] &&
        getPathType(source) === "directory";
      return { mount, source, mirror };
    }),
  );
  return {
    physicalName,
    name: spec.name,
    labels: spec.labels,
    vm,
    image: spec.image,
    ports: spec.ports,
    mounts,
    shm: sharedMemory(spec.resources.sharedMemorySize),
    owner: owner(),
    status,
    env: Object.fromEntries(
      Object.entries(spec.environment).map(([k, v]) => [k, digest(v)]),
    ),
  };
}

export type Launch = Awaited<ReturnType<typeof planLaunch>> & {
  readonly id?: string;
};

function launchDisks(plan: Launch) {
  return persistentDisks(plan.mounts.map(({ mount }) => mount));
}

export function recordPath(root: string, name: string) {
  if (!/^sb-[a-f0-9-]{36}$/u.test(name)) {
    throw new Error("Invalid Microsandbox physical name.");
  }
  return path.join(root, `${name}.json`);
}

export function record(root: string, plan: Launch) {
  const stage = createTemporaryDirectoryIn(root, "record-");
  using _cleanup = { [Symbol.dispose]: () => removePath(stage) };
  const file = path.join(stage, "launch.json");
  writeTextFile(file, JSON.stringify(plan));
  renamePath(file, recordPath(root, plan.physicalName));
}

export function loadLaunch(root: string, name: string): Launch {
  const file = recordPath(root, name);
  if (getPathType(file) !== "file") {
    throw new Error(`Missing ownership record for ${name}.`);
  }
  const plan: Launch = JSON.parse(readTextFile(file));
  if (plan.physicalName !== name) {
    throw new Error(`Unexpected Microsandbox owner: ${name}`);
  }
  return plan;
}

export function createBuilder(
  context: LocalContext,
  plan: Launch,
  environment: SandboxInstanceSpec["environment"],
): SandboxBuilder {
  const { vm } = plan;
  const b = vmBuilder(context, plan.physicalName)
    .nestedVirt(vm.nestedVirtualization === true)
    .image(plan.image.reference)
    .pullPolicy("never")
    .user("root")
    .init("/bin/sh", initArgs(vm, plan.status !== undefined))
    .envs({ ...environment })
    .labels(labels(plan))
    .cpus(vm.cpus)
    .memory(size(vm.memoryBytes))
    .rootDisk(size(vm.rootDiskBytes))
    .ephemeral(true)
    .detached(true);
  configureNetwork(b, vm.network, plan.ports);
  for (const { socketPath, guestPort } of vm.hostEndpoints) {
    b.vsock(socketPath, guestPort);
  }
  for (const { mount, source, mirror } of plan.mounts) {
    b.volume(mount.targetPath, (m) => {
      const id = persistentDiskId(mount);
      if (id) return m.namedWith(id, "existing", "disk").nodev().nosuid();
      const bind = m
        .bind(source)
        .owner(plan.owner.uid, plan.owner.gid)
        .hostPermissions(mirror ? "mirror" : "private");
      return mount.readOnly ? bind.readonly() : bind.quota(bindQuotaMiB(vm));
    });
  }
  const shm = plan.shm;
  if (shm) {
    b.volume("/dev/shm", (m) => m.tmpfs().size(shm));
  }
  const disk = diskName(vm);
  if (vm.engines.kinds.length) {
    b.volume(enginePath, (m) =>
      disk
        ? m.namedWith(disk, "existing", "disk")
        : m.owned({ kind: "disk", sizeMib: size(vm.engines.diskBytes) }),
    );
  }
  const status = plan.status;
  if (status) {
    b.env("SANDBOX_SUPERVISOR_STATUS", statusFile).volume(statusFile, (m) =>
      m.bind(status).quota(bindQuotaMiB(vm)),
    );
  }
  return b;
}

function expectedMounts(plan: Launch) {
  const options = {
    nodev: false,
    noexec: false,
    nosuid: false,
    readonly: false,
  };
  const common = {
    options,
    host_permissions: "private",
    stat_virtualization: "strict",
  };
  const bind = {
    ...common,
    type: "Bind",
    follow_root_symlinks: false,
    // Records from before configurable quotas have an unset SDK quota.
    quota_mib:
      plan.vm.bindMountQuotaBytes === undefined ? null : bindQuotaMiB(plan.vm),
  };
  const mounts: Record<string, unknown>[] = plan.mounts
    .filter(({ mount }) => !persistentDiskId(mount))
    .map(({ mount, source, mirror }) => ({
      ...bind,
      quota_mib: mount.readOnly ? null : bind.quota_mib,
      guest: mount.targetPath,
      host: source,
      host_permissions: mirror ? "mirror" : "private",
      options: {
        ...options,
        readonly: mount.readOnly,
        override_uid: plan.owner.uid,
        override_gid: plan.owner.gid,
      },
    }));
  for (const [name, target] of launchDisks(plan)) {
    mounts.push({
      ...common,
      type: "Named",
      name,
      guest: target,
      options: { ...options, nodev: true, nosuid: true },
      follow_root_symlinks: false,
    });
  }
  if (plan.shm) {
    mounts.push({
      type: "Tmpfs",
      guest: "/dev/shm",
      size_mib: plan.shm,
      options,
    });
  }
  if (plan.status) {
    mounts.push({ ...bind, host: plan.status, guest: statusFile });
  }
  const disk = diskName(plan.vm, plan.owner);
  if (plan.vm.engines.kinds.length) {
    mounts.push({
      ...common,
      guest: enginePath,
      ...(disk
        ? { type: "Named", name: disk, follow_root_symlinks: false }
        : {
            type: "Owned",
            storage: {
              kind: "disk",
              capacity_mib: size(plan.vm.engines.diskBytes),
            },
          }),
    });
  }
  return mounts;
}

function matchesMounts(plan: Launch, mounts: unknown) {
  const expected = expectedMounts(plan);
  return (
    Array.isArray(mounts) &&
    mounts.length === expected.length &&
    expected.every((mount) =>
      mounts.some((actual) => isDeepStrictEqual(actual, mount)),
    )
  );
}

function matchesEnvironment(
  plan: Launch,
  entries: readonly { key: string; value: string }[],
) {
  const env = new Map(entries.map(({ key, value }) => [key, value]));
  if (
    plan.status !== undefined &&
    env.get("SANDBOX_SUPERVISOR_STATUS") !== statusFile
  ) {
    return false;
  }
  return Object.entries(plan.env).every(([key, hash]) => {
    const value = env.get(key);
    return value !== undefined && digest(value) === hash;
  });
}

export function verifyActive(
  plan: Launch,
  raw: string,
  identity: { home: string; id: string },
) {
  const report = JSON.parse(raw);
  const active = report.active_config;
  const { vm } = plan;
  function mismatch(section: string): never {
    throw new Error(
      `Cannot verify active Microsandbox configuration for ${plan.name}: ${section}.`,
    );
  }
  if (
    report.name !== plan.physicalName ||
    report.status !== "Running" ||
    !isDeepStrictEqual(report.pending_changes, []) ||
    !active ||
    active.name !== plan.physicalName
  ) {
    mismatch("instance identity or status");
  }
  if (
    active.manifest_digest !== plan.image.digest ||
    active.pull_policy !== "Never"
  ) {
    mismatch("image digest or pull policy");
  }
  if (
    active.lifecycle?.ephemeral !== true ||
    active.security_profile !== "default" ||
    active.runtime?.user !== "root" ||
    active.external_mount_policy !== "strict" ||
    !isDeepStrictEqual(active.patches, [])
  ) {
    mismatch("lifecycle or security settings");
  }
  const sandboxLabels = Object.fromEntries(
    Object.entries(active.labels ?? {}).filter(([key]) =>
      key.startsWith("sb."),
    ),
  );
  function check(section: string, actual: unknown, expected: unknown) {
    if (!isDeepStrictEqual(actual, expected)) {
      mismatch(section);
    }
  }
  check("labels", sandboxLabels, labels(plan));
  check("init command", active.init, {
    cmd: "/bin/sh",
    args: initArgs(vm, plan.status !== undefined),
    env: [],
  });
  check("resources", active.resources, {
    cpus: vm.cpus,
    max_cpus: vm.cpus,
    memory_mib: vm.memoryBytes / MiB,
    max_memory_mib: vm.memoryBytes / MiB,
    nested_virt: vm.nestedVirtualization,
  });
  check("image or root disk", active.image, {
    Oci: {
      reference: plan.image.reference,
      root_disk: { kind: "managed", size_mib: vm.rootDiskBytes / MiB },
    },
  });
  check(
    "VSock routes",
    active.vsock?.routes ?? [],
    vm.hostEndpoints.map((e) => ({
      port: e.guestPort,
      host_socket: e.socketPath,
      socket_type: "stream",
    })),
  );
  if (!matchesMounts(plan, active.mounts)) {
    mismatch("mounts");
  }
  if (!matchesEnvironment(plan, active.env ?? [])) {
    mismatch("environment");
  }
  verifyNetwork(active.network, vm.network, plan.ports, identity);
}

export async function inspectRunning(
  context: LocalContext,
  guest: Sandbox,
  plan: Launch,
  root: string,
  msbPath: string,
  exec: RuntimeExecutor,
): Promise<SandboxInstanceDetails> {
  // The SDK config omits the active manifest digest. Never log the full report.
  let raw: string;
  try {
    raw = await exec(msbPath, [
      "inspect",
      "--local",
      "--format",
      "json",
      guest.name,
    ]);
  } catch {
    throw new Error(`Cannot inspect active Microsandbox VM ${guest.name}.`);
  }
  verifyActive(plan, raw, {
    home: path.dirname(path.dirname(root)),
    id: guest.id,
  });
  await checkDisk(context, plan.vm, plan.owner);
  await checkPersistentDisks(context, launchDisks(plan).keys());
  const info = await guest.info();
  if (
    info.status !== "running" ||
    info.id !== guest.id ||
    info.name !== plan.physicalName
  ) {
    throw new Error("Microsandbox instance changed during inspection.");
  }
  return {
    id: guest.id,
    physicalName: guest.name,
    name: plan.name,
    state: "running",
    startedAt: info.createdAt ? new Date(info.createdAt) : null,
    labels: plan.labels,
    image: plan.image,
    mounts: plan.mounts.map((m) => m.mount),
    ports: plan.ports,
    vm: plan.vm,
  };
}
