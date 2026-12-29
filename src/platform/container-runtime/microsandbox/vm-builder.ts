import { randomUUID } from "node:crypto";
import { arch } from "node:os";
import path from "node:path";
import chalk from "chalk";
import { getHostEnvironment } from "#platform/environment/index.js";
import {
  fileSizeBytes,
  getPathType,
  listDirectory,
  readTextFile,
  removeDirectory,
  resolveRealPath,
  tryCreateDirectory,
  writeTextFile,
} from "#platform/filesystem/index.js";
import { getLogger } from "#platform/logging/index.js";
import { ExecError, getExitCodeForSignal } from "#platform/process/index.js";
import { getTerminal } from "#platform/terminal/index.js";
import { buildImageArguments } from "../image-operations.js";
import type { MicrosandboxOptions } from "../runtime-options.js";
import type {
  SandboxImage,
  SandboxImageBuildRequest,
} from "../sandbox-contract.js";
import {
  type BuilderGuest,
  type BuilderHost,
  builderHost,
  data,
  secrets,
} from "./builder-host.js";
import { routeSignals } from "./execution.js";
import type { ImageBuildResult } from "./local-builder.js";
import { reportProgress } from "./progress.js";
import { lock } from "./storage.js";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

async function removeOwned(
  host: BuilderHost,
  name: string,
  token: string,
  id?: string,
) {
  const guest = await host.lookup(name);
  if (!guest) return;
  if (guest.token !== token || (id !== undefined && guest.id !== id)) {
    throw new Error(`Cannot verify ownership of builder ${name}.`);
  }
  await guest.destroy();
}

async function recover(host: BuilderHost) {
  for (const name of listDirectory(host.root)) {
    if (!name.startsWith("sb-build-") || !uuid.test(name.slice(9))) continue;
    const dir = path.join(host.root, name);
    const marker = path.join(dir, "owner");
    const id = path.join(dir, "id");
    if (getPathType(dir) !== "directory" || getPathType(marker) !== "file") {
      continue;
    }
    const token = readTextFile(marker);
    if (!uuid.test(token)) continue;
    if (getPathType(id) !== null && getPathType(id) !== "file") {
      throw new Error("Invalid builder identity record.");
    }
    await removeOwned(
      host,
      name,
      token,
      getPathType(id) === "file" ? readTextFile(id) : undefined,
    );
    removeDirectory(dir);
  }
}

async function inputs(layers: readonly SandboxImageBuildRequest[]) {
  const mounts = new Map<string, string>();
  const requests: SandboxImageBuildRequest[] = [];
  async function bind(
    source: string,
    target: string,
    type: "file" | "directory",
  ) {
    if (!path.isAbsolute(source) || getPathType(source) !== type) {
      throw new Error(`Expected an approved build ${type} at ${source}.`);
    }
    mounts.set(target, await resolveRealPath(source));
  }
  for (const [index, layer] of layers.entries()) {
    const contextDirectory = `/inputs/${index}/context`;
    const dockerfilePath = `/inputs/${index}/Dockerfile`;
    await bind(layer.contextDirectory, contextDirectory, "directory");
    await bind(layer.dockerfilePath, dockerfilePath, "file");
    const ignore = `${layer.dockerfilePath}.dockerignore`;
    if (getPathType(ignore) !== null) {
      await bind(ignore, `${dockerfilePath}.dockerignore`, "file");
    }
    requests.push({ ...layer, contextDirectory, dockerfilePath });
  }
  return { mounts, requests };
}

async function command(
  vm: BuilderGuest,
  task: string,
  script: string,
  ...args: string[]
) {
  const result = await vm.run(["-c", script, "builder", ...args], null);
  if (result.code !== 0) {
    throw new ExecError(
      `${task} failed in the Microsandbox builder (exit ${result.code}).`,
      result.code,
    );
  }
  return result.stdout.trim();
}

async function build(
  vm: BuilderGuest,
  request: SandboxImageBuildRequest,
  architecture: string,
  signal: AbortSignal,
) {
  const { tag, output } = request;
  const message = `Building ${chalk.cyan(tag)} in a disposable VM`;
  await using cleanup = new AsyncDisposableStack();
  const args = [
    "build",
    "--builder",
    "default",
    "--platform",
    `linux/${architecture}`,
    "--progress=plain",
  ];
  for (const [index, secret] of request.secrets.entries()) {
    const value = getHostEnvironment().variables[secret.environmentVariable];
    if (!/^[\w.-]+$/u.test(secret.id) || value === undefined) {
      throw new Error("Invalid or missing Microsandbox build secret.");
    }
    const source = `${secrets}/${index}`;
    await vm.fs.write(source, value);
    cleanup.defer(() => vm.fs.remove(source));
    args.push("--secret", `id=${secret.id},src=${source}`);
  }
  args.push(
    ...buildImageArguments(
      { ...request, secrets: [] },
      { loadResult: true },
    ).slice(1),
  );
  const stream = output === "interactive" && !request.secrets.length;
  if (stream) {
    getLogger().info(`${message}...`);
  }
  const result = stream
    ? await vm.run(
        ["-c", 'exec docker "$@"', "builder", ...args],
        getTerminal(),
      )
    : await reportProgress(
        request,
        `${message} (output hidden to protect build secrets)`,
        () =>
          vm.run(
            ["-c", 'exec docker "$@" >/dev/null 2>&1', "builder", ...args],
            null,
          ),
      );
  signal.throwIfAborted();
  if (result.code !== 0) {
    throw new ExecError(
      `Build of ${tag} failed (exit ${result.code}). The VM permits only public TCP ports 80 and 443. For private registries or other ports, select a ready local builder.`,
      result.code,
    );
  }
}

async function finalImage(
  vm: BuilderGuest,
  host: BuilderHost,
  layer: SandboxImageBuildRequest,
  architecture: string,
  stop: () => Promise<void>,
) {
  const details = await command(
    vm,
    "Image inspection",
    'exec docker image inspect --format "$1" "$2"',
    '{{.Id}} {{.Size}} {{.Os}}/{{.Architecture}} {{index .Config.Labels "sandbox.managed"}} {{index .Config.Labels "dockerfile.hash"}}',
    layer.tag,
  );
  const [digest, bytes, platform, managed, hash] = details.split(" ");
  const sizeBytes = Number(bytes);
  if (
    !digest ||
    !/^sha256:[a-f0-9]{64}$/u.test(digest) ||
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes <= 0 ||
    platform !== `linux/${architecture}` ||
    managed !== "true" ||
    hash !== layer.labels["dockerfile.hash"]
  ) {
    throw new Error("Cannot verify the final VM builder image.");
  }
  return {
    image: { reference: layer.tag, digest },
    sizeBytes,
    async save(reference: string, archive: string) {
      host.check(sizeBytes, "export");
      const file = `${data}/export.tar`;
      await command(
        vm,
        "Tagging the final image",
        'exec docker tag "$1" "$2"',
        digest,
        reference,
      );
      await command(
        vm,
        "Image export",
        'exec docker save --output "$1" "$2"',
        file,
        reference,
      );
      const info = await vm.fs.stat(file);
      if (
        info.kind !== "file" ||
        !Number.isSafeInteger(info.size) ||
        info.size <= 0
      ) {
        throw new Error("Invalid VM builder archive.");
      }
      host.check(info.size, "copy");
      await vm.fs.copyToHost(file, archive);
      if (fileSizeBytes(archive) !== info.size) {
        throw new Error("Incomplete VM builder archive.");
      }
      await stop();
    },
  };
}

export async function withBuilderVm(
  options: MicrosandboxOptions,
  layers: readonly SandboxImageBuildRequest[],
  transfer: (result: ImageBuildResult) => Promise<SandboxImage>,
  open = builderHost,
): Promise<SandboxImage> {
  const architecture = arch() === "x64" ? "amd64" : arch();
  getTerminal().signal.throwIfAborted();
  const { requests, mounts } = await inputs(layers);
  const last = requests.at(-1);
  if (!last) {
    throw new Error("Missing builder layers.");
  }
  const host = await open(options, architecture);
  using _lock = await lock(host.root);
  await recover(host);
  const name = `sb-build-${randomUUID()}`;
  const token = randomUUID();
  const dir = path.join(host.root, name);
  if (!tryCreateDirectory(dir)) {
    throw new Error("Microsandbox builder directory already exists.");
  }
  writeTextFile(path.join(dir, "owner"), token);
  let vm: BuilderGuest | undefined;
  let stopping: Promise<void> | undefined;
  const controller = new AbortController();
  const stop = async (signal?: NodeJS.Signals) => {
    if (signal) {
      controller.abort(
        new ExecError(
          "Microsandbox build cancelled.",
          getExitCodeForSignal(signal),
        ),
      );
    }
    if (vm) {
      stopping ??= vm.destroy();
      await stopping;
    }
  };
  using _signals = routeSignals(
    { attachStdin: false, allocateTerminal: false },
    stop,
    () => controller.abort(),
  );
  try {
    getLogger().debug(
      `Starting disposable Microsandbox builder ${chalk.cyan(name)}`,
    );
    vm = await host.create(name, token, mounts);
    writeTextFile(path.join(dir, "id"), vm.id);
    controller.signal.throwIfAborted();
    await command(
      vm,
      "Docker startup",
      'exec timeout 30 sh -c "until docker info >/dev/null 2>&1; do sleep 0.2; done"',
    );
    for (const request of requests) {
      controller.signal.throwIfAborted();
      await build(vm, request, architecture, controller.signal);
    }
    const final = await finalImage(vm, host, last, architecture, stop);
    const image = await transfer({
      builder: "vm",
      sources: [],
      archiveRoot: dir,
      final,
    });
    controller.signal.throwIfAborted();
    return image;
  } catch (error) {
    controller.signal.throwIfAborted();
    throw error;
  } finally {
    if (vm) {
      await stop();
    } else {
      await removeOwned(host, name, token);
    }
    removeDirectory(dir);
  }
}
