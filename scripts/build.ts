import { spawn } from "node:child_process";
import { chmod, copyFile, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildContainerToolsBundle } from "./container-bundle.js";
import { buildPublicCliBundle } from "./public-cli-bundle.js";
import { prepareRuntimePackage } from "./runtime-package.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

const distDirectory = path.resolve(
  repoRoot,
  process.env.SANDBOX_BUILD_DIR ?? "dist",
);

const hostEntryPoint = path.join(distDirectory, "apps", "sandbox", "main.js");

const containerToolsDirectory = path.join(
  distDirectory,
  "apps",
  "sandbox-container-tools",
);

async function readPackageVersion(): Promise<string> {
  const packageJson = JSON.parse(
    await readFile(path.join(repoRoot, "package.json"), "utf8"),
  ) as { version?: unknown };
  if (typeof packageJson.version !== "string") {
    throw new Error("package.json must contain a string version");
  }
  return packageJson.version;
}

async function compileHostApplication(): Promise<void> {
  const typescriptCli = path.join(
    repoRoot,
    "node_modules",
    "typescript-native",
    "bin",
    "tsc",
  );

  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        typescriptCli,
        "-p",
        path.join(repoRoot, "tsconfig.build.json"),
        "--outDir",
        distDirectory,
      ],
      {
        cwd: repoRoot,
        stdio: "inherit",
      },
    );
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(
        new Error(
          signal
            ? `TypeScript compilation terminated by signal ${signal}`
            : `TypeScript compilation failed with exit code ${code ?? 1}`,
        ),
      );
    });
  });
}

await rm(distDirectory, { recursive: true, force: true });
await compileHostApplication();
const core = path.join(distDirectory, "microsandbox/core");

const bundle = await Bun.build({
  entrypoints: [
    path.join(
      repoRoot,
      "src/platform/container-runtime/microsandbox/provider.ts",
    ),
  ],
  outdir: path.join(core, "dist/internal"),
  target: "node",
  format: "esm",
  env: "disable",
});
if (!bundle.success) {
  throw new Error(`Microsandbox bundle failed:\n${bundle.logs.join("\n")}`);
}
await copyFile(
  path.join(repoRoot, "node_modules/@microsandbox/core/package.json"),
  path.join(core, "package.json"),
);
await buildPublicCliBundle({
  repoRoot,
  outdir: path.dirname(hostEntryPoint),
});
await buildContainerToolsBundle({
  repoRoot,
  outdir: containerToolsDirectory,
  version: await readPackageVersion(),
});
if (process.platform !== "win32") {
  await chmod(hostEntryPoint, 0o755);
}
await rm(path.join(repoRoot, "docker", "runtime"), {
  recursive: true,
  force: true,
});
await prepareRuntimePackage({ repoRoot, distDirectory });
