import { randomUUID } from "node:crypto";
import { arch } from "node:os";
import path from "node:path";
import chalk from "chalk";
import { getHostEnvironment } from "#platform/environment/index.js";
import {
  availableBytes,
  createTemporaryDirectoryIn,
  ensureDirectory,
  fileSizeBytes,
  removeDirectory,
} from "#platform/filesystem/index.js";
import { getLogger } from "#platform/logging/index.js";
import type { RuntimeExecutor } from "../executor.js";
import type { MicrosandboxOptions } from "../runtime-options.js";
import type {
  SandboxImage,
  SandboxImageBuildRequest,
  SandboxImageTransfer,
  SandboxRuntimeSelection,
} from "../sandbox-contract.js";
import { requireSpace } from "./capacity.js";
import {
  type ImageBuildResult,
  readyBuilder,
  selectBuilder,
} from "./local-builder.js";
import { reportProgress } from "./progress.js";
import { loadMicrosandbox } from "./sdk.js";
import { lock } from "./storage.js";
import { withBuilderVm } from "./vm-builder.js";

type Handle = { reference: string; manifestDigest: string | null };
interface ImageStore {
  list(): Promise<Handle[]>;
  inspect(reference: string): Promise<{
    handle: Handle & { architecture: string | null; os: string | null };
    config: { labels: Record<string, unknown> | null } | null;
  }>;
  load(file: string): Promise<Handle[]>;
  remove(reference: string): Promise<void>;
}

interface ImageDependencies {
  store(): Promise<ImageStore>;
  space(directory: string): number;
  withVm?(
    layers: readonly SandboxImageBuildRequest[],
    transfer: (result: ImageBuildResult) => Promise<SandboxImage>,
  ): Promise<SandboxImage>;
}

const managed =
  /^localhost\/sandbox-msb:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const digestPattern = /^sha256:[a-f0-9]{64}$/u;

async function verified(
  store: ImageStore,
  image: SandboxImage,
  architecture: string,
  hash?: string,
) {
  if (!managed.test(image.reference) || !digestPattern.test(image.digest)) {
    return null;
  }
  if (
    !(await store.list()).some(
      (h) =>
        h.reference === image.reference && h.manifestDigest === image.digest,
    )
  ) {
    return null;
  }
  const { handle, config } = await store.inspect(image.reference);
  if (
    handle.reference !== image.reference ||
    handle.manifestDigest !== image.digest ||
    handle.os !== "linux" ||
    handle.architecture !== architecture ||
    config?.labels?.["sandbox.managed"] !== "true" ||
    (hash !== undefined && config.labels["dockerfile.hash"] !== hash)
  ) {
    return null;
  }
  return image;
}

async function importFinal(
  home: string,
  store: ImageStore,
  deps: ImageDependencies,
  result: ImageBuildResult,
  architecture: string,
  request: SandboxImageBuildRequest,
) {
  const checkSpace = (
    size: number,
    operation: "image export" | "image import",
  ) => {
    if (!Number.isSafeInteger(size) || size <= 0) {
      throw new Error(`Cannot verify the size for Microsandbox ${operation}.`);
    }
    const growth =
      operation === "image export"
        ? 3 * size
        : 2 * Math.max(size, result.final.sizeBytes);
    requireSpace(
      { directory: home, growth, available: deps.space(home) },
      operation,
    );
  };
  checkSpace(result.final.sizeBytes, "image export");
  const reference = `localhost/sandbox-msb:${randomUUID()}`;
  if ((await store.list()).some((h) => h.reference === reference)) {
    throw new Error(`Image already exists: ${reference}`);
  }
  using cleanup = new DisposableStack();
  const directory = createTemporaryDirectoryIn(home, ".sandbox-import-");
  cleanup.defer(() => removeDirectory(directory));
  const archive = path.join(directory, "image.tar");
  getLogger().debug(
    `Exporting ${result.final.image.digest} from ${result.builder} to ${reference}`,
  );
  const tag = chalk.cyan(request.tag);
  const source =
    result.builder === "vm" ? "the builder VM" : chalk.cyan(result.builder);
  await reportProgress(
    request,
    `Exporting ${tag} (${(result.final.sizeBytes / 1024 ** 3).toFixed(2)} GiB) from ${source}`,
    () => result.final.save(reference, archive),
  );
  const archiveBytes = fileSizeBytes(archive);
  checkSpace(archiveBytes, "image import");
  const loaded = await reportProgress(
    request,
    `Importing ${tag} (${(archiveBytes / 1024 ** 3).toFixed(2)} GiB archive) into Microsandbox`,
    () => store.load(archive),
  );
  const entry = loaded[0];
  if (
    loaded.length === 1 &&
    entry?.reference === reference &&
    entry.manifestDigest
  ) {
    const image = { reference, digest: entry.manifestDigest };
    if (
      await verified(
        store,
        image,
        architecture,
        request.labels["dockerfile.hash"],
      )
    ) {
      if (request.output === "interactive") {
        getLogger().info(`Imported ${tag} into Microsandbox.`);
      }
      return image;
    }
  }
  throw new Error(
    `Cannot verify the imported Microsandbox image ${reference}.`,
  );
}

export function createMicrosandboxImages(
  exec: RuntimeExecutor,
  options: MicrosandboxOptions,
  deps: ImageDependencies = {
    store: async () => (await loadMicrosandbox()).sdk.Image,
    space: availableBytes,
    withVm: (layers, transfer) => withBuilderVm(options, layers, transfer),
  },
): Omit<SandboxRuntimeSelection, "runtime"> {
  const architecture = arch() === "x64" ? "amd64" : arch();
  const transfer: SandboxImageTransfer = {
    architecture,
    async withExclusiveAccess(operation, onWait) {
      const directory = path.join(
        getHostEnvironment().dataHomeDirectory,
        "sandbox",
        "microsandbox-images",
      );
      ensureDirectory(directory);
      using _lock = await lock(directory, undefined, onWait);
      return await operation();
    },
    async findImported(image, hash) {
      return verified(await deps.store(), image, architecture, hash);
    },
    async removeObsolete(image) {
      const store = await deps.store();
      if (!(await verified(store, image, architecture))) return false;
      await store.remove(image.reference);
      return true;
    },
    async buildAndImport(layers) {
      const request = layers.at(-1);
      if (!request?.labels["dockerfile.hash"]) {
        throw new Error("Missing final image hash.");
      }
      const { homeDirectory, variables } = getHostEnvironment();
      const home = variables.MSB_HOME || homeDirectory;
      if (!path.isAbsolute(home)) {
        throw new Error("MSB_HOME must be absolute.");
      }
      ensureDirectory(home);
      requireSpace(
        { directory: home, growth: 0, available: deps.space(home) },
        "image preparation",
      );
      const store = await deps.store();
      const selected = await selectBuilder(
        exec,
        options.builder,
        architecture,
        layers,
      );
      const transferFinal = (result: ImageBuildResult) =>
        importFinal(
          result.archiveRoot ?? home,
          store,
          deps,
          result,
          architecture,
          request,
        );
      if (selected.kind === "local") {
        const result = await selected.builder.build(layers);
        const image = await transferFinal(result);
        return { image, builder: result.builder, sources: result.sources };
      }
      if (!deps.withVm) {
        throw new Error(
          selected.kind === "vm"
            ? "The VM builder is unavailable."
            : "No local builder is ready and the VM builder is unavailable.",
        );
      }
      const image = await deps.withVm(layers, transferFinal);
      return { image, builder: "vm", sources: [] };
    },
  };
  return {
    imageTransfer: transfer,
    imageOwnershipKey: `microsandbox:${architecture}`,
    imageBuilder: {
      async isAvailable(image) {
        return Boolean(await transfer.findImported(image));
      },
      async build(request) {
        return (await transfer.buildAndImport([request])).image;
      },
      async removeUnused(request) {
        const local =
          request.builder &&
          (options.builder === "auto" || options.builder === request.builder) &&
          (await readyBuilder(request.builder, exec, architecture));
        if (!local) {
          return { removed: [], skipped: [], estimatedReclaimedBytes: 0 };
        }
        return local.builder.removeUnused(request);
      },
    },
  };
}
