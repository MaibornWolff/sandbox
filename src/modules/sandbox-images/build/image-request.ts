import path from "node:path";
import type {
  SandboxImage,
  SandboxImageBuildRequest,
} from "#platform/container-runtime/index.js";
import { getHostEnvironment } from "#platform/environment/index.js";
import type { readState } from "#platform/state/index.js";
import { SANDBOX_MANAGED_IMAGE_LABEL } from "../image-cleanup.js";
import type { BuildPlan } from "./image-build-planning.js";

export function recordBuilderImage(
  images: NonNullable<ReturnType<typeof readState>["sandboxImages"]>,
  owner: string,
  request: SandboxImageBuildRequest,
  image: SandboxImage,
) {
  const key = `${owner}:${request.tag}`;
  const previous = images[key];
  const owned = new Set(previous?.ownedDigests);
  if (previous) {
    owned.add(previous.digest);
  }
  owned.delete(image.digest);
  images[key] = {
    ...image,
    labels: request.labels,
    ...(owned.size ? { ownedDigests: [...owned] } : {}),
  };
}

export function imageRequest(
  { layer, state }: BuildPlan["layers"][number],
  silent: boolean,
): SandboxImageBuildRequest {
  const { dockerfilePath, imageName: tag } = layer;
  const { expectedHash: hash, forceNoCache: noCache } = state;
  const variables = getHostEnvironment().variables;
  const buildArguments: Record<string, string> = {};
  if (variables.SANDBOX_HOST_UID && variables.SANDBOX_HOST_GID) {
    buildArguments.HOST_UID = variables.SANDBOX_HOST_UID;
    buildArguments.HOST_GID = variables.SANDBOX_HOST_GID;
  }
  return {
    tag,
    dockerfilePath,
    contextDirectory: path.dirname(dockerfilePath),
    buildArguments,
    labels: { "dockerfile.hash": hash, [SANDBOX_MANAGED_IMAGE_LABEL]: "true" },
    secrets:
      layer.type !== "base" && variables.GITHUB_TOKEN
        ? [{ id: "GITHUB_TOKEN", environmentVariable: "GITHUB_TOKEN" }]
        : [],
    cachePolicy: noCache ? "bypass" : "use",
    output: silent ? "silent" : "interactive",
  };
}
