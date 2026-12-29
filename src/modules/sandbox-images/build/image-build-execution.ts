import chalk from "chalk";
import type {
  SandboxImage,
  SandboxRuntimeSelection,
} from "#platform/container-runtime/index.js";
import { getLogger } from "#platform/logging/index.js";
import { readState, writeState } from "#platform/state/index.js";
import { getErrorMessage } from "#shared/errors/index.js";
import { warnIfNoSpaceError } from "../disk-space-diagnostics.js";
import type {
  BuildImagesOptions,
  BuildImagesResult,
  BuildTrigger,
  CacheStrategy,
} from "../image-build-contracts.js";
import { removeUnusedManagedImages } from "../image-cleanup.js";
import { getFinalImage } from "./final-image-selection.js";
import { type BuildPlan, planLayerBuilds } from "./image-build-planning.js";
import { imageRequest, recordBuilderImage } from "./image-request.js";
import { migrateLegacyDockerfiles } from "./legacy-dockerfile-migration.js";
import { resolveTransferredImage } from "./transferred-images.js";

class ImageBuildError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
  ) {
    super(message);
    this.name = "ImageBuildError";
  }
}

function getBuildExitCode(error: unknown): number {
  if (
    error &&
    typeof error === "object" &&
    "exitCode" in error &&
    typeof error.exitCode === "number"
  ) {
    return error.exitCode;
  }
  return 1;
}

function createBuildFailure(err: unknown, imageName: string): ImageBuildError {
  const message = getErrorMessage(err);
  return new ImageBuildError(
    `Failed to build ${imageName}\n${message}`,
    getBuildExitCode(err),
  );
}

/**
 * Build from a Dockerfile on disk
 */
async function buildFromDockerfilePath(
  entry: BuildPlan["layers"][number],
  service: SandboxRuntimeSelection,
  silent: boolean,
): Promise<SandboxImage> {
  const request = imageRequest(entry, silent);
  const logger = getLogger();
  logger.debug(`Building from Dockerfile path: ${request.dockerfilePath}`);
  const image = await service.imageBuilder.build(request, () => {
    entry.state.built = true;
  });
  const images = readState().sandboxImages ?? {};
  recordBuilderImage(images, service.imageOwnershipKey, request, image);
  writeState({ sandboxImages: images });
  logger.debug(`Successfully resolved immutable image ${image.digest}`);
  return image;
}

function getBuildPolicyLog(
  buildTrigger: BuildTrigger,
  cacheStrategy: CacheStrategy,
): string {
  return `trigger=${buildTrigger}, cache=${cacheStrategy}`;
}

async function executeBuildPlan(
  plan: BuildPlan,
  service: SandboxRuntimeSelection,
  silent: boolean,
): Promise<{ readonly image: SandboxImage; readonly builtAny: boolean }> {
  if (plan.finalImage && plan.layers.at(-1)?.state.shouldBuild === false) {
    getLogger().debug(
      `Checking local image ${chalk.cyan(plan.finalImage.reference)}`,
    );
    if (await service.imageBuilder.isAvailable(plan.finalImage)) {
      return { image: plan.finalImage, builtAny: false };
    }
    getLogger().warn(
      `The recorded image ${chalk.cyan(plan.finalImage.reference)} is missing or has changed. Checking all image layers.`,
    );
  }

  let finalImage: SandboxImage | undefined;
  for (const entry of plan.layers) {
    const { layer, state } = entry;
    try {
      finalImage = await buildFromDockerfilePath(entry, service, silent);
      state.currentLabelHash = state.expectedHash;
      state.imageExists = true;
    } catch (err) {
      warnIfNoSpaceError(err, service.runtime);
      throw createBuildFailure(err, layer.imageName);
    }
  }

  if (!finalImage) throw new Error("The image build plan is empty.");
  return { image: finalImage, builtAny: true };
}

/**
 * Cleanup dangling images after a successful build
 * Non-fatal - logs warning but doesn't block build
 */
async function cleanupDanglingImagesAfterBuild(
  service: SandboxRuntimeSelection,
): Promise<void> {
  const logger = getLogger();
  try {
    const stats = await removeUnusedManagedImages(service);
    if (stats.removed > 0) {
      logger.info(`Cleaned ${stats.removed} old images (${stats.freedSpace})`);
    }
  } catch (err) {
    logger.warn(`Image cleanup failed: ${err}`);
  }
}

/**
 * Build all image layers (base → user → project)
 */
export async function buildImages(
  service: SandboxRuntimeSelection,
  options: BuildImagesOptions,
  silent = false,
): Promise<BuildImagesResult> {
  const {
    targetLayer,
    buildTrigger = "if-needed",
    cacheStrategy = "native",
    projectRoot,
  } = options;

  if (options.noBuild && !service.imageTransfer) {
    const imageName = getFinalImage(projectRoot);
    const image =
      readState().sandboxImages?.[`${service.imageOwnershipKey}:${imageName}`];
    if (!image || !/^sha256:[a-f0-9]+$/u.test(image.digest)) {
      throw new Error(
        `No complete image record exists for ${imageName}. Run sandbox build first or retry without --no-build.`,
      );
    }
    return { imageName, image, layers: [] };
  }
  const logger = getLogger();
  logger.debug("Resolving sandbox images");
  logger.startTiming("Build images");

  logger.debug(
    `Runtime: ${service.runtime.runtime}, Silent: ${silent}, Target: ${targetLayer || "all"}, Policy: ${getBuildPolicyLog(buildTrigger, cacheStrategy)}`,
  );
  logger.debug(`Resolved project root: ${projectRoot}`);

  if (!options.noBuild) {
    migrateLegacyDockerfiles(projectRoot);
  }
  const plan = await planLayerBuilds(service.runtime, {
    projectRoot,
    targetLayer,
    buildTrigger,
    cacheStrategy,
  });
  const execution = service.imageTransfer
    ? await resolveTransferredImage(
        plan,
        service.imageOwnershipKey,
        service.imageTransfer,
        options.noBuild === true,
        silent,
      )
    : await executeBuildPlan(plan, service, silent);

  if (!silent && execution.builtAny && cacheStrategy === "none") {
    logger.success("All layers rebuilt with fresh packages");
  }
  if (execution.builtAny) await cleanupDanglingImagesAfterBuild(service);

  const imageName = getFinalImage(projectRoot);

  logger.endTiming("Build images");
  logger.debug("Build images completed");

  return {
    imageName,
    image: execution.image,
    layers: plan.layers.map(({ layer, state }) => ({
      type: layer.type,
      image: layer.imageName,
      selected: layer.selected,
      cache: !state.forceNoCache,
      built: state.built ?? false,
    })),
  };
}
