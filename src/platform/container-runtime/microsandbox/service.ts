import { randomUUID } from "node:crypto";
import path from "node:path";
import type { LocalContext, Sandbox } from "microsandbox";
import { getClock } from "#platform/clock/index.js";
import { getHostEnvironment } from "#platform/environment/index.js";
import {
  createTemporaryDirectoryIn,
  getPathType,
  listDirectory,
  readTextFile,
  removePath,
  writeTextFile,
} from "#platform/filesystem/index.js";
import { getLogger } from "#platform/logging/index.js";
import { getTerminal } from "#platform/terminal/index.js";
import type { RuntimeExecutor } from "../executor.js";
import { cleanupHostEndpoints } from "../host-endpoints.js";
import type { MicrosandboxOptions } from "../runtime-options.js";
import { runtimeCapabilities } from "../runtime-types.js";
import {
  SandboxInstanceNameConflictError,
  type SandboxInstanceOperations,
  type SandboxInstanceQuery,
  type SandboxInstanceSpec,
  type SandboxRuntime,
} from "../sandbox-contract.js";
import {
  attach,
  execute,
  follow,
  linuxSignal,
  logCommand,
  open,
  routeSignals,
} from "./execution.js";
import {
  createBuilder,
  inspectRunning,
  type Launch,
  loadLaunch,
  managed,
  planLaunch,
  record,
  recordPath,
  validate,
} from "./launch.js";
import { loadMicrosandbox } from "./sdk.js";
import {
  assertDisksAvailable,
  catalog,
  diskName,
  lock,
  owner,
  persistentDisks,
  prepareDisk,
  seedVolumes,
  storageOperations,
} from "./storage.js";

async function all(context: LocalContext) {
  const guests: Sandbox[] = [];
  let cursor: string | undefined;
  do {
    const page = await context.sandboxes.listWith((b) => {
      b = b.label(managed, "v1");
      return cursor ? b.cursor(cursor) : b;
    });
    guests.push(...page.sandboxes);
    cursor = page.nextCursor;
  } while (cursor);
  return guests;
}

async function owned(context: LocalContext, root: string, guest: Sandbox) {
  const plan = loadLaunch(root, guest.name);
  const config = await guest.config();
  if (
    (plan.id !== undefined && plan.id !== guest.id) ||
    config.kind !== "local" ||
    config.spec.labels[managed] !== "v1" ||
    config.spec.labels["sb.alias"] !== plan.name ||
    config.spec.name !== guest.name
  ) {
    throw new Error("Unverified Microsandbox ownership.");
  }
  return { guest, plan, context, root };
}

async function lookup(id: string) {
  const { context, sdk } = await loadMicrosandbox();
  const guest = (await all(context)).find((g) => g.id === id);
  if (!guest) return null;
  try {
    return await owned(context, await catalog(context), guest);
  } catch (error) {
    if (error instanceof sdk.SandboxNotFoundError) return null;
    throw error;
  }
}

async function storageInUse(context: LocalContext, root: string, id: string) {
  for (const guest of await all(context)) {
    const { plan } = await owned(context, root, guest);
    if (
      plan.mounts.some(
        ({ mount }) => mount.type === "storage" && mount.storage.id === id,
      )
    ) {
      return true;
    }
  }
  return false;
}

async function running(id: string) {
  const item = await lookup(id);
  if (!item || (await item.guest.status()) !== "running") {
    throw new Error(`Microsandbox VM is not running: ${id}`);
  }
  return item.guest;
}

async function destroy(guest: Sandbox, root: string, force: boolean) {
  const { sdk } = await loadMicrosandbox();
  try {
    await guest.destroy({ force, timeoutMs: 10000 });
  } catch (error) {
    if (!(error instanceof sdk.SandboxNotFoundError)) {
      throw error;
    }
  }
  discardLaunch(root, guest.name);
}

function discardLaunch(root: string, name: string) {
  const file = recordPath(root, name);
  if (getPathType(file) !== "file") return;
  cleanupHostEndpoints(loadLaunch(root, name).vm.hostEndpoints);
  removePath(file);
}

async function remove(id: string, force: boolean) {
  const item = await lookup(id);
  if (!item) return;
  const { guest, root } = item;
  if (
    !force &&
    !["created", "stopped", "crashed"].includes(await guest.status())
  ) {
    throw new Error(`Microsandbox VM is still active: ${id}`);
  }
  await destroy(guest, root, force);
}

async function signalInit(id: string) {
  try {
    await signal(id, "SIGTERM");
  } catch (error) {
    if (!(await lookup(id))) return;
    getLogger().warn(
      `Cannot signal Microsandbox init for ${id}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function stopAndRemove(id: string) {
  const item = await lookup(id);
  if (!item) return;
  const { guest, root } = item;
  const { sdk } = await loadMicrosandbox();
  const clock = getClock();
  const deadline = clock.now() + 60_000;
  try {
    if ((await guest.status()) === "running") {
      await signalInit(id);
    }
    while (clock.now() < deadline) {
      if (["stopped", "crashed", "created"].includes(await guest.status())) {
        await destroy(guest, root, false);
        return;
      }
      await clock.sleep(250);
    }
    getLogger().warn(
      `Microsandbox VM ${id} did not stop. Forced removal can lose unflushed data.`,
    );
    await destroy(guest, root, true);
  } catch (error) {
    if (!(error instanceof sdk.SandboxNotFoundError)) {
      throw error;
    }
    await destroy(guest, root, false);
  }
}

async function reconcile(
  context: LocalContext,
  root: string,
  spec?: SandboxInstanceSpec,
) {
  const disk = spec?.vm && diskName(spec.vm);
  const disks = persistentDisks(spec?.mounts ?? []);
  const guests = await all(context);
  for (const guest of guests) {
    const { plan } = await owned(context, root, guest);
    if (["created", "stopped", "crashed"].includes(await guest.status())) {
      await destroy(guest, root, false);
      continue;
    }
    if (plan.name === spec?.name) {
      throw new SandboxInstanceNameConflictError(plan.name);
    }
    assertDisksAvailable(
      disks,
      plan.mounts.map(({ mount }) => mount),
      plan.name,
    );
    if (disk && diskName(plan.vm, plan.owner) === disk) {
      throw new Error(`Microsandbox engine disk is in use by ${plan.name}.`);
    }
  }
  for (const entry of listDirectory(root)) {
    if (
      /^sb-[0-9a-f-]{36}\.json$/u.test(entry) &&
      !guests.some((g) => `${g.name}.json` === entry)
    ) {
      discardLaunch(root, entry.slice(0, -5));
    }
  }
}

async function boot(
  spec: SandboxInstanceSpec,
  exec: RuntimeExecutor,
  status?: string,
) {
  const vm = validate(spec);
  const { context, sdk, msbPath } = await loadMicrosandbox();
  const image = await sdk.Image.get(spec.image.reference);
  if (
    image.manifestDigest !== spec.image.digest ||
    image.reference !== spec.image.reference
  ) {
    throw new Error(
      "Cached Microsandbox image changed. Rebuild the workspace.",
    );
  }
  const root = await catalog(context);
  using _lock = await lock(root);
  await reconcile(context, root, spec);
  const name = `sb-${randomUUID()}`;
  const plan = await planLaunch(context, spec, vm, name, status);
  await prepareDisk(context, root, vm);
  await seedVolumes(context, spec.image, spec.mounts, vm);
  const b = createBuilder(context, plan, spec.environment);
  record(root, plan);
  let guest: Sandbox | undefined;
  try {
    guest = await b.create();
    record(root, { ...plan, id: guest.id });
    await inspectRunning(context, guest, plan, root, msbPath, exec);
    return guest;
  } catch (error) {
    if (error instanceof sdk.SandboxAlreadyExistsError) {
      removePath(recordPath(root, name));
      throw new SandboxInstanceNameConflictError(spec.name, { cause: error });
    }
    try {
      const created =
        guest ?? (await all(context)).find((g) => g.name === name);
      if (created) {
        await owned(context, root, created);
        await destroy(created, root, true);
      } else {
        removePath(recordPath(root, name));
      }
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        `Microsandbox startup and cleanup failed for ${name}.`,
      );
    }
    throw error;
  }
}

async function signal(id: string, sig: NodeJS.Signals) {
  const guest = await running(id);
  if (sig === "SIGKILL") {
    await guest.killWithTimeout(5000);
    return;
  }
  const result = await execute(
    guest,
    {
      command: [
        "/bin/sh",
        "-c",
        'kill -"$1" 1',
        "signal",
        String(linuxSignal(sig)),
      ],
      user: "root",
    },
    5_000,
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `Cannot send ${sig} to Microsandbox init: ${result.stderr}`,
    );
  }
}

function instances(exec: RuntimeExecutor): SandboxInstanceOperations {
  const inspect = async (guest: Sandbox, plan: Launch, root: string) => {
    const { context, msbPath } = await loadMicrosandbox();
    return inspectRunning(context, guest, plan, root, msbPath, exec);
  };
  async function summary(
    context: LocalContext,
    root: string,
    guest: Sandbox,
    query: SandboxInstanceQuery,
  ) {
    const { plan } = await owned(context, root, guest);
    if (
      !Object.entries(query.labels ?? {}).every(([k, v]) =>
        v === null ? Object.hasOwn(plan.labels, k) : plan.labels[k] === v,
      )
    ) {
      return null;
    }
    const info = await guest.info();
    const state = (
      {
        running: "running",
        created: "created",
        starting: "created",
        paused: "paused",
        draining: "stopping",
        stopped: "exited",
        crashed: "dead",
      } as const
    )[info.status];
    if (
      (!query.all && state !== "running") ||
      (query.states?.length && !query.states.includes(state))
    ) {
      return null;
    }
    if (state === "running") return inspect(guest, plan, root);
    return {
      id: guest.id,
      physicalName: guest.name,
      name: plan.name,
      state,
      labels: plan.labels,
      image: plan.image,
      startedAt: info.createdAt ? new Date(info.createdAt) : null,
    };
  }
  return {
    async reconcileOrphans() {
      const { context } = await loadMicrosandbox();
      const root = await catalog(context);
      using _lock = await lock(root);
      await reconcile(context, root);
    },
    async list(query = {}) {
      const { context, sdk } = await loadMicrosandbox();
      const guests = await all(context);
      if (!guests.length) return [];
      const root = await catalog(context);
      const entries = [];
      for (const guest of guests) {
        try {
          const item = await summary(context, root, guest, query);
          if (item) {
            entries.push(item);
          }
        } catch (error) {
          if (!(error instanceof sdk.SandboxNotFoundError)) {
            throw error;
          }
        }
      }
      return entries;
    },
    async inspect(id) {
      const item = await lookup(id);
      return item ? inspect(item.guest, item.plan, item.root) : null;
    },
    async startDetached(spec) {
      const guest = await boot(spec, exec);
      return { id: guest.id, physicalName: guest.name };
    },
    async runAttached(spec, session) {
      if (session.attachStdin || session.allocateTerminal) {
        throw new Error(
          "Use an attached exec session for interactive Microsandbox commands.",
        );
      }
      const { context } = await loadMicrosandbox();
      const root = await catalog(context);
      const dir = createTemporaryDirectoryIn(root, "foreground-");
      using cleanup = new DisposableStack();
      cleanup.defer(() => removePath(dir));
      const file = path.join(dir, "status");
      writeTextFile(file, "");
      const guest = await boot(spec, exec, file);
      try {
        const terminal = getTerminal();
        const failure = Promise.withResolvers<never>();
        using _signals = routeSignals(
          session,
          (s) => signal(guest.id, s),
          failure.reject,
        );
        await using logs = follow(Promise.resolve(guest), {
          onOutput: (b) => terminal.stderr.write(b),
          onError: (b) => terminal.stderr.write(b),
        });
        await Promise.race([guest.waitUntilStopped(), failure.promise]);
        await logs.completion;
        const value =
          getPathType(file) === "file" ? readTextFile(file).trim() : "";
        const exitCode = Number(value);
        if (!/^\d{1,3}$/u.test(value) || exitCode > 255) {
          throw new Error(
            "Microsandbox stopped without a verified supervisor exit status.",
          );
        }
        return { exitCode, stdout: "", stderr: "" };
      } finally {
        await remove(guest.id, true);
        discardLaunch(root, guest.name);
      }
    },
    signal,
    stopAndRemove,
    remove: (id, opts) => remove(id, opts?.force ?? false),
    async exec(id, spec) {
      return execute(await running(id), spec);
    },
    async openExec(id, spec) {
      return open(await running(id), spec);
    },
    async execAttached(id, spec, session) {
      return attach(await running(id), spec, session);
    },
    async readLogs(id, query) {
      const result = await execute(
        await running(id),
        logCommand(query?.tail, false),
      );
      if (result.exitCode !== 0) {
        throw new Error(
          `Cannot read Microsandbox supervisor log: ${result.stderr}`,
        );
      }
      return result.stdout;
    },
    followLogs: (id, request) => follow(running(id), request),
  };
}

export function createMicrosandboxRuntime(
  exec: RuntimeExecutor,
  options: MicrosandboxOptions,
): SandboxRuntime {
  const operations = instances(exec);
  return {
    runtime: "microsandbox",
    capabilities: runtimeCapabilities("microsandbox"),
    instances: operations,
    storage: storageOperations(
      loadMicrosandbox,
      options.persistDiskBytes,
      storageInUse,
    ),
    async ensureHostReady() {
      const { version, msbPath } = await loadMicrosandbox();
      const home = getHostEnvironment().variables.MSB_HOME;
      if (home && (!path.isAbsolute(home) || Buffer.byteLength(home) > 52)) {
        throw new Error(
          "Use a short absolute MSB_HOME for Microsandbox sockets.",
        );
      }
      await exec(msbPath, ["doctor"]);
      return {
        version,
        hostAccessName: "",
        memory: { bytes: options.memoryBytes, scope: "per-instance-default" },
      };
    },
    async getCompatibilityIdentity() {
      const mapping = owner();
      return `microsandbox:${(await loadMicrosandbox()).version}:${mapping.uid}:${mapping.gid}`;
    },
    async withInstanceStartup(operation, project) {
      if (!project) {
        throw new Error("Missing Microsandbox workspace identity.");
      }
      const { context } = await loadMicrosandbox();
      using _workspace = await lock(await catalog(context), project);
      return await operation();
    },
    getDiskSpaceAdvice: () =>
      "Free space in the local Microsandbox store. Preserve persistent engine disks and named volumes.",
  };
}
