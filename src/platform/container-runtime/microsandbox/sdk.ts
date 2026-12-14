import { pathToFileURL } from "node:url";
import type * as Microsandbox from "microsandbox";
import { getHostEnvironment } from "#platform/environment/index.js";
import {
  getPackageRootPath,
  isStandaloneInstallation,
  resolveRealPath,
} from "#platform/filesystem/index.js";
import { resolveLoader } from "./assets.js";
import type { microsandbox } from "./provider.js";

export async function loadMicrosandbox(): Promise<{
  readonly sdk: typeof Microsandbox;
  readonly context: Microsandbox.LocalContext;
  readonly version: string;
  readonly msbPath: string;
  readonly libkrunfwPath: string;
}> {
  const host = getHostEnvironment();
  for (const key of ["MSB_PATH", "MSB_LIBKRUNFW_PATH"]) {
    if (host.variables[key] !== undefined)
      throw new Error(
        `Unset ${key} to use the Microsandbox runtime installed with Sandbox.`,
      );
  }
  const root = await resolveRealPath(getPackageRootPath());
  const file = await resolveLoader(root, isStandaloneInstallation());
  const provider: { readonly microsandbox: typeof microsandbox } = await import(
    pathToFileURL(file).href
  );
  return provider.microsandbox;
}
