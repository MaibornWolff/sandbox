import chalk from "chalk";
import type {
  SandboxImageBuilder,
  SandboxImageTransfer,
} from "#platform/container-runtime/index.js";
import { getLogger } from "#platform/logging/index.js";
import { readState, writeState } from "#platform/state/index.js";

export const SANDBOX_MANAGED_IMAGE_LABEL = "sandbox.managed";

interface RemovalStats {
  readonly failures?: { resource: string; error: string }[];
  readonly removed: number;
  readonly freedSpace: string;
}

interface SandboxImageCleanupServices {
  readonly imageBuilder: SandboxImageBuilder;
  readonly imageTransfer?: SandboxImageTransfer;
  readonly imageOwnershipKey: string;
}

async function removeOldImports(
  images: NonNullable<ReturnType<typeof readState>["sandboxImages"]>,
  prefix: string,
  transfer: SandboxImageTransfer,
) {
  let removed = 0;
  const failures: { resource: string; error: string }[] = [];
  for (const [key, image] of Object.entries(images)) {
    if (
      key !== `${prefix}obsolete:${image.reference}` ||
      image.labels?.[SANDBOX_MANAGED_IMAGE_LABEL] !== "true"
    ) {
      continue;
    }
    if (
      Object.entries(images).some(
        ([other, record]) =>
          other !== key && record.reference === image.reference,
      )
    ) {
      continue;
    }
    try {
      if (await transfer.removeObsolete(image)) {
        delete images[key];
        removed++;
      }
    } catch (error) {
      failures.push({ resource: image.reference, error: String(error) });
      getLogger().warn(`Kept Microsandbox image ${image.reference}: ${error}`);
    }
  }

  return { removed, failures };
}

async function cleanTransferred(
  services: SandboxImageCleanupServices,
  transfer: SandboxImageTransfer,
): Promise<RemovalStats> {
  const prefix = `${services.imageOwnershipKey}:`;
  const images = readState().sandboxImages ?? {};
  let { removed, failures } = await removeOldImports(images, prefix, transfer);
  let bytes = 0;
  for (const builder of ["podman", "docker"] as const) {
    const records = Object.entries(images)
      .filter(([key]) => key.startsWith(`${prefix}builder:${builder}:`))
      .map(([, value]) => value);
    const current = new Set(
      Object.entries(images)
        .filter(
          ([key]) =>
            key.startsWith(`${builder}:`) ||
            key.includes(`:builder:${builder}:`),
        )
        .map(([, record]) => record.digest),
    );
    const candidates = [
      ...new Set(records.flatMap((record) => record.ownedDigests ?? [])),
    ].filter(
      (digest) => !current.has(digest) && /^sha256:[a-f0-9]{64}$/u.test(digest),
    );
    if (!candidates.length) continue;
    const result = await services.imageBuilder.removeUnused({
      builder,
      candidates,
      managedLabel: { key: SANDBOX_MANAGED_IMAGE_LABEL, value: "true" },
    });
    const deleted = new Set(result.removed.map((item) => item.digest));
    removed += deleted.size;
    bytes += result.estimatedReclaimedBytes;
    for (const record of records) {
      record.ownedDigests = record.ownedDigests?.filter(
        (digest) => !deleted.has(digest),
      );
    }
  }
  if (removed) {
    writeState({ sandboxImages: images });
  }
  return { removed, freedSpace: formatImageSize(bytes), failures };
}

export async function removeUnusedManagedImages(
  services: SandboxImageCleanupServices,
): Promise<RemovalStats> {
  const transfer = services.imageTransfer;
  if (transfer) {
    return transfer.withExclusiveAccess(() =>
      cleanTransferred(services, transfer),
    );
  }
  const logger = getLogger();
  const prefix = `${services.imageOwnershipKey}:`;
  const state = readState();
  const sandboxImages = state.sandboxImages ?? {};
  const candidates = [
    ...new Set(
      Object.entries(sandboxImages)
        .filter(([key]) => key.startsWith(prefix))
        .flatMap(([, image]) => [image.digest, ...(image.ownedDigests ?? [])]),
    ),
  ];
  logger.debug(`Found ${candidates.length} managed image cleanup candidates`);
  const result = await services.imageBuilder.removeUnused({
    candidates,
    managedLabel: { key: SANDBOX_MANAGED_IMAGE_LABEL, value: "true" },
  });
  for (const image of result.removed) {
    logger.debug(`Removed unused managed image ${chalk.cyan(image.digest)}`);
  }
  for (const image of result.skipped) {
    logger.debug(`Kept image ${chalk.cyan(image.digest)}: ${image.reason}`);
  }
  if (result.removed.length > 0) {
    const removed = new Set(result.removed.map((image) => image.digest));
    writeState({
      sandboxImages: Object.fromEntries(
        Object.entries(sandboxImages).flatMap(([key, image]) => {
          if (!key.startsWith(prefix)) return [[key, image]];
          if (removed.has(image.digest)) return [];
          const retainedOwnedDigests = (image.ownedDigests ?? []).filter(
            (digest) => !removed.has(digest),
          );
          if (retainedOwnedDigests.length > 0) {
            return [[key, { ...image, ownedDigests: retainedOwnedDigests }]];
          }
          const updatedImage = {
            reference: image.reference,
            digest: image.digest,
            ...(image.labels ? { labels: image.labels } : {}),
          };
          return [[key, updatedImage]];
        }),
      ),
    });
  }
  return {
    removed: result.removed.length,
    freedSpace: formatImageSize(result.estimatedReclaimedBytes),
  };
}

/** @testonly */
export function formatImageSize(bytes: number): string {
  if (bytes === 0) return "0B";

  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = bytes;
  let unitIndex = 0;

  while (size >= 1000 && unitIndex < units.length - 1) {
    size /= 1000;
    unitIndex++;
  }

  const formatted =
    size >= 10 ? size.toFixed(1) : size.toFixed(2).replace(/\.?0+$/, "");

  return `${formatted}${units[unitIndex]}`;
}
