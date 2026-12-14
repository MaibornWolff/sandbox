import path from "node:path";
import chalk from "chalk";
import {
  getPathType,
  hashDirectoryContents,
  isExecutableFile,
  readTextFile,
  resolveRealPath,
} from "#platform/filesystem/index.js";

const version = "0.8.5";

function targetFor(platform: NodeJS.Platform, cpu: string) {
  if (platform === "darwin" && cpu === "arm64") return "darwin-arm64";
  if (platform === "linux" && (cpu === "arm64" || cpu === "x64"))
    return `linux-${cpu}-gnu`;
  if (platform === "win32" && (cpu === "arm64" || cpu === "x64"))
    return `win32-${cpu}-msvc`;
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
  if (getPathType(local) !== null || path.basename(modules) !== "node_modules")
    return local;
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
  const core = standalone
    ? path.join(full, "core")
    : dependency(root, "@microsandbox/core");
  await verifyPackage(full, "microsandbox");
  await verifyPackage(core, "@microsandbox/core");
  if (standalone) return asset(path.join(root, standaloneLoader));
  await asset(path.join(core, "dist/index.js"));
  await asset(path.join(core, "dist/internal/provider.js"));
  return asset(
    path.join(
      root,
      import.meta.url.endsWith(".ts")
        ? "src/platform/container-runtime/microsandbox/provider.ts"
        : "dist/platform/container-runtime/microsandbox/provider.js",
    ),
  );
}

async function releaseProvider(
  manifest: string,
  dataHome: string,
  name: string,
) {
  if (!path.isAbsolute(dataHome))
    throw new Error("Microsandbox requires an absolute data directory.");
  const prefix = path.join(dataHome, "sandbox", "microsandbox", version);
  const directory = path.join(prefix, "node_modules", name);
  if (getPathType(directory) !== "directory") {
    throw new Error(
      `Missing Microsandbox provider. Install ${chalk.cyan(`${name}@${version}`)} in ${chalk.dim(prefix)}. See docs/MICROSANDBOX.md.`,
    );
  }
  const expected = readTextFile(await asset(manifest)).trim();
  if (
    (await resolveRealPath(directory)) !== directory ||
    hashDirectoryContents(directory) !== expected
  ) {
    throw new Error(
      `Microsandbox provider checksum mismatch at ${chalk.dim(directory)}. Reinstall ${chalk.cyan(`${name}@${version}`)}.`,
    );
  }
  return directory;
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
  const manifest = path.join(full, "provider.sha256");
  const provider = !standalone
    ? dependency(full, providerName)
    : getPathType(manifest) !== null
      ? await releaseProvider(manifest, dataHome, providerName)
      : path.join(full, "provider");
  await verifyPackage(provider, providerName);
  const firmware =
    platform === "darwin"
      ? "libkrunfw.5.dylib"
      : platform === "win32"
        ? "libkrunfw.dll"
        : "libkrunfw.so.5.6.1";
  const msbPath = await asset(
    path.join(provider, "bin", platform === "win32" ? "msb.exe" : "msb"),
  );
  if (!isExecutableFile(msbPath, platform))
    throw new Error(
      `Microsandbox runtime is not executable: ${chalk.dim(msbPath)}`,
    );
  return {
    addon: await asset(path.join(provider, `microsandbox.${target}.node`)),
    libkrunfwPath: await asset(path.join(provider, "lib", firmware)),
    msbPath,
    version,
  };
}
