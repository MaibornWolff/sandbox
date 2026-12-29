import { getHostEnvironment } from "#platform/environment/index.js";
import { getLogger } from "#platform/logging/index.js";
import { createDockerImageOperations } from "../docker/images.js";
import type { RuntimeExecutor } from "../executor.js";
import type { ImageDetails } from "../image-contract.js";
import type { MicrosandboxOptions } from "../runtime-options.js";
import {
  createSandboxImageBuilder,
  resolveContentAddressedImage,
} from "../sandbox-adapter.js";
import type {
  BuilderImage,
  SandboxImage,
  SandboxImageBuildRequest,
} from "../sandbox-contract.js";

type LocalEngine = "docker" | "podman";

interface ExportSource {
  readonly image: SandboxImage;
  readonly sizeBytes: number;
  save(reference: string, archive: string): Promise<void>;
}

export interface ImageBuildResult {
  readonly builder: LocalEngine | "vm";
  readonly archiveRoot?: string;
  readonly sources: readonly BuilderImage[];
  readonly final: ExportSource;
}

function localSocket(value: string): string {
  if (!/^unix:\/\/\/[^\s?#]+$/u.test(value)) {
    throw new Error("Expected a local Unix socket.");
  }
  return value;
}

async function localArguments(
  engine: LocalEngine,
  exec: RuntimeExecutor,
  signal: AbortSignal,
): Promise<string[]> {
  const { platform, variables } = getHostEnvironment();
  if (engine === "docker") {
    if (variables.BUILDKIT_HOST || variables.BUILDX_BUILDER) {
      throw new Error("An external BuildKit builder is configured.");
    }
    const endpoint =
      (!variables.DOCKER_CONTEXT && variables.DOCKER_HOST) ||
      (
        await exec(
          "docker",
          ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
          { signal },
        )
      ).trim();
    return ["--host", localSocket(endpoint)];
  }
  if (variables.CONTAINER_CONNECTION) {
    throw new Error("A Podman connection is configured.");
  }
  if (variables.CONTAINER_HOST) {
    return ["--url", localSocket(variables.CONTAINER_HOST)];
  }
  if (platform === "linux") return ["--remote=false"];
  const machine = (
    await exec(
      "podman",
      [
        "machine",
        "inspect",
        "--format",
        "{{.State}} {{.ConnectionInfo.PodmanSocket.Path}}",
      ],
      { signal },
    )
  ).trim();
  if (!machine.startsWith("running /")) {
    throw new Error("The local Podman machine is not running.");
  }
  return ["--url", localSocket(`unix://${machine.slice(8)}`)];
}

export async function readyBuilder(
  engine: LocalEngine,
  exec: RuntimeExecutor,
  architecture: string,
) {
  const signal = AbortSignal.timeout(5000);
  try {
    const args = await localArguments(engine, exec, signal);
    const builderArgs = engine === "docker" ? ["--builder", "default"] : [];
    const run: RuntimeExecutor = (command, commandArgs, options) => {
      const pinned =
        commandArgs?.[0] === "build"
          ? [
              "build",
              "--platform",
              `linux/${architecture}`,
              ...builderArgs,
              ...commandArgs.slice(1),
            ]
          : (commandArgs ?? []);
      return exec(command, [...args, ...pinned], {
        ...options,
        env: {
          ...options?.env,
          ...(engine === "docker"
            ? {
                DOCKER_CONTEXT: "",
                DOCKER_HOST: args[1] ?? "",
                BUILDX_NO_DEFAULT_ATTESTATIONS: "1",
              }
            : {}),
        },
      });
    };
    await run(engine, ["info"], { signal });
    const operations = createDockerImageOperations(engine, run);
    const builder = createSandboxImageBuilder(
      operations,
      resolveContentAddressedImage,
    );
    function matches(details: ImageDetails, request: SandboxImageBuildRequest) {
      return (
        details.architecture === architecture &&
        details.os === "linux" &&
        Object.entries(request.labels).every(
          ([k, v]) => details.labels[k] === v,
        )
      );
    }
    async function match(layers: readonly SandboxImageBuildRequest[]) {
      const firstForced = layers.findIndex(
        (layer) => layer.cachePolicy === "bypass",
      );
      const end = firstForced < 0 ? layers.length : firstForced;
      for (let index = end - 1; index >= 0; index--) {
        const request = layers[index];
        if (!request) continue;
        const details = await operations.inspect(request.tag);
        if (details && matches(details, request)) {
          return { score: index + 1, details, tag: request.tag };
        }
      }
      return { score: 0, details: null, tag: "" };
    }
    async function save(
      image: SandboxImage,
      reference: string,
      archive: string,
    ) {
      if (await operations.inspect(reference)) {
        throw new Error(`Image already exists: ${reference}`);
      }
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(async () => {
        const tagged = await operations.inspect(reference);
        if (tagged && identity(tagged) === image.digest) {
          await run(engine, ["rmi", reference]);
        }
      });
      await run(engine, ["tag", image.digest, reference]);
      const tagged = await operations.inspect(reference);
      if (!tagged || identity(tagged) !== image.digest) {
        throw new Error("Export tag does not match the builder image.");
      }
      await run(engine, [
        "save",
        ...(engine === "podman" ? ["--format", "oci-archive"] : []),
        "--output",
        archive,
        reference,
      ]);
    }
    async function buildLayer(request: SandboxImageBuildRequest) {
      const existing = await operations.inspect(request.tag);
      if (existing && existing.labels["sandbox.managed"] !== "true") {
        throw new Error(`Refusing to replace unmanaged image ${request.tag}.`);
      }
      if (request.output === "interactive") {
        getLogger().info(`Building ${request.tag} with ${engine}...`);
      }
      const final = await operations.build(request);

      if (!matches(final, request)) {
        throw new Error(`Unexpected platform or labels for ${request.tag}.`);
      }

      return final;
    }
    async function build(
      layers: readonly SandboxImageBuildRequest[],
      onBuild?: (tag: string) => void,
    ): Promise<ImageBuildResult> {
      const sources: BuilderImage[] = [];
      const { score: start, details, tag } = await match(layers);
      let final = details;
      if (final) {
        sources.push({ tag, reference: final.id, digest: identity(final) });
      }
      for (const request of layers.slice(start)) {
        final = await buildLayer(request);
        onBuild?.(request.tag);
        sources.push({
          tag: request.tag,
          reference: final.id,
          digest: identity(final),
        });
      }
      const image = sources.at(-1);
      if (!final || !image) {
        throw new Error("Missing final builder image.");
      }
      return {
        builder: engine,
        sources,
        final: {
          image,
          sizeBytes: final.sizeBytes,
          save: (reference, archive) => save(image, reference, archive),
        },
      };
    }
    return { builder, build, match };
  } catch (error) {
    getLogger().debug(`Local ${engine} builder unavailable: ${error}`);
    return null;
  }
}

function identity(details: ImageDetails): string {
  const digest = resolveContentAddressedImage({
    id: details.id,
    reference: details.id,
  }).digest;
  if (!/^sha256:[a-f0-9]{64}$/u.test(digest)) {
    throw new Error("Builder returned an invalid image digest.");
  }
  return digest;
}

export async function selectBuilder(
  exec: RuntimeExecutor,
  choice: MicrosandboxOptions["builder"],
  architecture: string,
  layers: readonly SandboxImageBuildRequest[],
) {
  if (choice === "vm") return { kind: "vm" } as const;
  const engines: LocalEngine[] =
    choice === "auto" ? ["podman", "docker"] : [choice];
  let best: Awaited<ReturnType<typeof readyBuilder>> = null;
  let highest = -1;
  for (const engine of engines) {
    const candidate = await readyBuilder(engine, exec, architecture);
    if (!candidate) continue;
    const { score } = await candidate.match(layers);
    if (score > highest) {
      best = candidate;
      highest = score;
    }
    if (score === layers.length) break;
  }
  if (best) return { kind: "local", builder: best } as const;
  if (choice !== "auto") {
    throw new Error(
      `The requested ${choice} builder is not ready locally. Start it or change the builder setting.`,
    );
  }
  return { kind: "unavailable" } as const;
}
