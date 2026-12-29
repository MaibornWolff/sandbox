import path from "node:path";
import chalk from "chalk";
import {
  createTemporaryDirectoryIn,
  ensurePath,
  getPathType,
  hashDirectoryContents,
  isExecutableFile,
  readTextFile,
  removePath,
  renamePath,
  resolveRealPath,
} from "#platform/filesystem/index.js";

import { getLogger } from "#platform/logging/index.js";
import { unpackVerifiedPackage } from "#platform/npm/index.js";

const version = "0.8.5";

function targetFor(platform: NodeJS.Platform, cpu: string) {
  if (platform === "darwin" && cpu === "arm64") return "darwin-arm64";
  if (platform === "linux" && (cpu === "arm64" || cpu === "x64")) {
    return `linux-${cpu}-gnu`;
  }
  if (platform === "win32" && (cpu === "arm64" || cpu === "x64")) {
    return `win32-${cpu}-msvc`;
  }
  throw new Error(`Microsandbox does not support ${platform}-${cpu}.`);
}

async function asset(file: string) {
  if (getPathType(file) !== "file" || (await resolveRealPath(file)) !== file) {
    throw new Error(
      `Missing or unsafe Microsandbox asset ${chalk.dim(file)}. Install Sandbox with Microsandbox support and optional dependencies.`,
    );
  }
  return file;
}

function dependency(root: string, name: string) {
  const local = path.join(root, "node_modules", name);
  const parent = path.dirname(root);
  const modules = path.basename(parent).startsWith("@")
    ? path.dirname(parent)
    : parent;
  if (
    getPathType(local) !== null ||
    path.basename(modules) !== "node_modules"
  ) {
    return local;
  }
  return path.join(modules, name);
}

async function verifyPackage(directory: string, name: string) {
  const metadata = JSON.parse(
    readTextFile(await asset(path.join(directory, "package.json"))),
  );
  if (metadata.name !== name || metadata.version !== version) {
    throw new Error(
      `Expected ${chalk.cyan(name)} ${version}, got ${metadata.name} ${metadata.version}. Reinstall Sandbox.`,
    );
  }
}

export const standaloneLoader =
  "native/microsandbox/core/dist/internal/provider.js";

function sdkRoot(root: string, standalone: boolean) {
  return standalone
    ? path.join(root, "native/microsandbox")
    : dependency(root, "microsandbox");
}

export async function resolveLoader(root: string, standalone: boolean) {
  const full = sdkRoot(root, standalone);
  await verifyPackage(full, "microsandbox");
  if (!standalone && import.meta.url.endsWith(".ts")) {
    const core = dependency(root, "@microsandbox/core");
    await verifyPackage(core, "@microsandbox/core");
    await asset(path.join(core, "dist/index.js"));
    await asset(path.join(core, "dist/internal/provider.js"));
    return asset(
      path.join(
        root,
        "src/platform/container-runtime/microsandbox/provider.ts",
      ),
    );
  }
  const core = path.join(
    root,
    standalone ? "native" : "dist",
    "microsandbox/core",
  );
  await verifyPackage(core, "@microsandbox/core");
  return asset(path.join(core, "dist/internal/provider.js"));
}

async function releaseInfo(manifest: string, dataHome: string, name: string) {
  if (!path.isAbsolute(dataHome)) {
    throw new Error("Microsandbox requires an absolute data directory.");
  }
  const prefix = path.join(dataHome, "sandbox", "microsandbox", version);
  const directory = path.join(prefix, "node_modules", name);
  const { spec, integrity, sha256 } = JSON.parse(
    readTextFile(await asset(manifest)),
  );
  if (spec !== `${name}@${version}`) {
    throw new Error(
      `Expected ${chalk.cyan(`${name}@${version}`)} in ${chalk.dim(manifest)}.`,
    );
  }
  return { directory, spec, integrity, sha256 };
}

export async function prepareReleaseProvider(
  root: string,
  platform: NodeJS.Platform,
  cpu: string,
  dataHome: string,
) {
  const manifest = path.join(sdkRoot(root, true), "provider.json");
  if (getPathType(manifest) === null) return;
  const name = `@superradcompany/microsandbox-${targetFor(platform, cpu)}`;
  const { directory, spec, integrity, sha256 } = await releaseInfo(
    manifest,
    dataHome,
    name,
  );
  if (getPathType(directory) !== null) return;
  const parent = path.dirname(directory);
  await ensurePath(parent);
  if ((await resolveRealPath(parent)) !== parent) {
    throw new Error(`Unsafe Microsandbox provider path: ${chalk.dim(parent)}`);
  }
  getLogger().info(`Downloading ${chalk.cyan(spec)}...`);
  const temp = createTemporaryDirectoryIn(parent, "download-");
  using cleanup = new DisposableStack();
  cleanup.defer(() => removePath(temp));
  const staged = await unpackVerifiedPackage(name, version, integrity, temp);
  if (hashDirectoryContents(staged) !== sha256) {
    throw new Error(
      `Microsandbox provider checksum mismatch for ${chalk.cyan(spec)}.`,
    );
  }
  try {
    renamePath(staged, directory);
  } catch (error) {
    if (getPathType(directory) !== "directory") {
      throw error;
    }
  }
}

async function releaseProvider(
  manifest: string,
  dataHome: string,
  name: string,
) {
  const { directory, sha256 } = await releaseInfo(manifest, dataHome, name);
  if (
    (await resolveRealPath(directory)) !== directory ||
    hashDirectoryContents(directory) !== sha256
  ) {
    throw new Error(
      `Microsandbox provider checksum mismatch. Remove ${chalk.dim(directory)} and retry.`,
    );
  }
  return directory;
}

function providerDirectory(
  root: string,
  standalone: boolean,
  name: string,
  dataHome: string,
) {
  if (!standalone) return dependency(root, name);
  const manifest = path.join(root, "provider.json");
  if (getPathType(manifest) === null) return path.join(root, "provider");
  return releaseProvider(manifest, dataHome, name);
}

function firmwareName(platform: NodeJS.Platform) {
  if (platform === "darwin") return "libkrunfw.5.dylib";
  if (platform === "win32") return "libkrunfw.dll";
  return "libkrunfw.so.5.6.1";
}

export async function resolveMicrosandboxAssets(
  root: string,
  standalone: boolean,
  platform: NodeJS.Platform,
  cpu: string,
  dataHome: string,
) {
  const target = targetFor(platform, cpu);
  const providerName = `@superradcompany/microsandbox-${target}`;
  const full = sdkRoot(root, standalone);
  const provider = await providerDirectory(
    full,
    standalone,
    providerName,
    dataHome,
  );
  await verifyPackage(provider, providerName);
  const msbPath = await asset(
    path.join(provider, "bin", platform === "win32" ? "msb.exe" : "msb"),
  );
  if (!isExecutableFile(msbPath, platform)) {
    throw new Error(
      `Microsandbox runtime is not executable: ${chalk.dim(msbPath)}`,
    );
  }
  return {
    addon: await asset(path.join(provider, `microsandbox.${target}.node`)),
    libkrunfwPath: await asset(
      path.join(provider, "lib", firmwareName(platform)),
    ),
    msbPath,
    version,
  };
}
