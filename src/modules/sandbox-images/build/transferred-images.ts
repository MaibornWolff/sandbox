import type {
  SandboxImage,
  SandboxImageTransfer,
} from "#platform/container-runtime/index.js";
import { getLogger } from "#platform/logging/index.js";
import { readState, writeState } from "#platform/state/index.js";
import type { BuildPlan } from "./image-build-planning.js";
import { imageRequest, recordBuilderImage } from "./image-request.js";

export async function resolveTransferredImage(
  plan: BuildPlan,
  owner: string,
  transfer: SandboxImageTransfer,
  noBuild: boolean,
  silent: boolean,
): Promise<{ image: SandboxImage; builtAny: boolean }> {
  const requests = plan.layers.map((entry) => imageRequest(entry, silent));
  const final = requests.at(-1);
  if (!final) {
    throw new Error("Missing final image layer.");
  }
  const key = `${owner}:${final.tag}`;
  const hash = final.labels["dockerfile.hash"];
  const bypass = requests.some((request) => request.cachePolicy === "bypass");
  async function cached() {
    if (bypass) return null;
    const recorded = readState().sandboxImages?.[key];
    if (!recorded || recorded.labels?.["dockerfile.hash"] !== hash) {
      return null;
    }
    return transfer.findImported(
      { reference: recorded.reference, digest: recorded.digest },
      hash,
    );
  }
  const image = await cached();
  if (image) return { image, builtAny: false };
  if (noBuild) {
    throw new Error(
      `No matching Microsandbox import for ${final.tag}. Run sandbox build first or retry without --no-build.`,
    );
  }
  return transfer.withExclusiveAccess(
    async () => {
      const imported = await cached();
      if (imported) return { image: imported, builtAny: false };
      const result = await transfer.buildAndImport(requests, (tag) => {
        const entry = plan.layers.find((e) => e.layer.imageName === tag);
        if (entry) entry.state.built = true;
      });
      const images = readState().sandboxImages ?? {};
      const previous = images[key];
      if (previous && previous.reference !== result.image.reference) {
        images[`${owner}:obsolete:${previous.reference}`] = previous;
      }
      images[key] = {
        ...result.image,
        labels: { ...final.labels, "sandbox.builder": result.builder },
      };
      for (const { tag, reference, digest } of result.sources) {
        const request = requests.find((layer) => layer.tag === tag);
        if (!request || result.builder === "vm") {
          throw new Error(`Unexpected builder image: ${tag}`);
        }
        const source = { reference, digest };
        recordBuilderImage(images, result.builder, request, source);
        recordBuilderImage(
          images,
          `${owner}:builder:${result.builder}`,
          request,
          source,
        );
      }
      writeState({ sandboxImages: images });
      return { image: result.image, builtAny: true };
    },
    () => {
      if (!silent) {
        getLogger().info(
          "Waiting for another Microsandbox image operation to finish...",
        );
      }
    },
  );
}
