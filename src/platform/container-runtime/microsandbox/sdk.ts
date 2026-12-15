import { arch } from "node:os";
import { pathToFileURL } from "node:url";
import type * as Microsandbox from "microsandbox";
import { getHostEnvironment } from "#platform/environment/index.js";
import {
  getPackageRootPath,
  isStandaloneInstallation,
  resolveRealPath,
} from "#platform/filesystem/index.js";
import { prepareReleaseProvider, resolveLoader } from "./assets.js";
import type { microsandbox } from "./provider.js";

export function vmBuilder(
  context: Microsandbox.LocalContext,
  name: string,
): Microsandbox.SandboxBuilder {
  // Sandbox does not use these metrics. On macOS, the default memory scan
  // used 35% of one CPU core for an idle 32 GiB VM, compared with 0.3% without it.
  return context.sandboxes.builder(name).disableMetricsSample();
}

export async function loadMicrosandbox(): Promise<{
  readonly sdk: typeof Microsandbox;
  readonly context: Microsandbox.LocalContext;
  readonly version: string;
  readonly msbPath: string;
  readonly libkrunfwPath: string;
}> {
  const host = getHostEnvironment();
  for (const key of ["MSB_PATH", "MSB_LIBKRUNFW_PATH"]) {
    if (host.variables[key] !== undefined) {
      throw new Error(
        `Unset ${key} to use the Microsandbox runtime installed with Sandbox.`,
      );
    }
  }
  const root = await resolveRealPath(getPackageRootPath());
  const standalone = isStandaloneInstallation();
  const file = await resolveLoader(root, standalone);
  if (standalone) {
    await prepareReleaseProvider(
      root,
      host.platform,
      arch(),
      host.dataHomeDirectory,
    );
  }
  const provider: { readonly microsandbox: typeof microsandbox } = await import(
    pathToFileURL(file).href
  );
  return provider.microsandbox;
}
