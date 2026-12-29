import { createRequire } from "node:module";
import { arch, platform } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as sdk from "@microsandbox/core";
import { registerFullProvider } from "@microsandbox/core/provider";
import { readProcessEnvironment } from "#platform/environment/index.js";
import {
  getPackageRootPath,
  resolveRealPath,
} from "#platform/filesystem/index.js";
import { resolveMicrosandboxAssets, standaloneLoader } from "./assets.js";

type Binding = ReturnType<Parameters<typeof registerFullProvider>[0]>;

// The native library accepts only one runtime pair per process.
// ESM evaluates this entry once, even when two callers load it concurrently.
async function openProvider() {
  const root = await resolveRealPath(getPackageRootPath());
  const standalone =
    fileURLToPath(import.meta.url) === path.join(root, standaloneLoader);
  const files = await resolveMicrosandboxAssets(
    root,
    standalone,
    platform(),
    arch(),
    readProcessEnvironment().dataHomeDirectory,
  );
  const { addon, msbPath, libkrunfwPath, version } = files;
  const native: Binding = createRequire(import.meta.url)(addon);
  if (!native.setRuntimeMsbPath || !native.setRuntimeLibkrunfwPath) {
    throw new Error(`Incompatible Microsandbox provider. Expected ${version}.`);
  }
  native.setRuntimeMsbPath(msbPath);
  native.setRuntimeLibkrunfwPath(libkrunfwPath);
  const actual = await native.resolveRuntimeVersion(msbPath);
  if (actual !== version) {
    throw new Error(
      `Expected Microsandbox runtime ${version}, got ${actual ?? "unknown"}.`,
    );
  }
  const pair = JSON.parse(native.resolveRuntime("{}"));
  if (pair.msb_path !== msbPath || pair.libkrunfw_path !== libkrunfwPath) {
    throw new Error(
      "Microsandbox did not select the installed runtime and firmware.",
    );
  }
  registerFullProvider(() => native, version);
  const context = new sdk.LocalContext();
  return { sdk, context, version, msbPath, libkrunfwPath };
}

export const microsandbox = await openProvider();
