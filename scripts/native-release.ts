import "core-js/stable/async-disposable-stack/index.js";
import { spawnSync } from "node:child_process";
import {
  access,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import chalk from "chalk";
import { z } from "zod";
import { hashDirectoryContents } from "../src/platform/filesystem/index.js";
import {
  archiveName,
  collectNativeCandidates,
  type NativeCandidate,
  type NativeTarget,
  nativeTargets,
  sha256,
  versionSchema,
  writeLocalFormula,
} from "./native-release-files.js";
import {
  ReleaseCommandError,
  requireCommandSuccess,
  runReleaseCommand,
} from "./release-command.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

const hostBundle = "dist/apps/sandbox/main.js";

const clipboardPath = "native/clipboard.node";

const packageSchema = z.object({
  name: z.literal("@maibornwolff/sandbox"),
  version: versionSchema,
});

function run(command: string, args: readonly string[], cwd: string): void {
  requireCommandSuccess(command, runReleaseCommand(command, args, cwd));
}

function tar(): string {
  return process.platform === "win32"
    ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
    : "tar";
}

function executable(root: string): string {
  return path.join(
    root,
    "bin",
    process.platform === "win32" ? "sandbox.exe" : "sandbox",
  );
}

function makeArchive(
  target: NativeTarget,
  stage: string,
  archive: string,
): void {
  if (target.platform === "darwin") {
    run("ditto", ["-c", "-k", stage, archive], repoRoot);
  } else {
    run(
      tar(),
      [target.extension === "zip" ? "-acf" : "-czf", archive, "-C", stage, "."],
      repoRoot,
    );
  }
}

async function includeBunNotices(stage: string): Promise<void> {
  const source = `https://github.com/oven-sh/bun/tree/bun-v${Bun.version}`;
  const url = `https://raw.githubusercontent.com/oven-sh/bun/bun-v${Bun.version}/LICENSE.md`;
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok)
    throw new Error(
      `Could not download Bun notices from ${url}: HTTP ${response.status}`,
    );
  await writeFile(path.join(stage, "BUN-LICENSE.md"), await response.text());
  await writeFile(
    path.join(stage, "BUN-RELINK.md"),
    `# Relink the standalone CLI\n\nThis executable includes [Bun ${Bun.version}](${source}).\nSee BUN-LICENSE.md for Bun's linked libraries and WebKit rebuild instructions.\n\nThe archive includes the JavaScript input in ${hostBundle}.\nTo relink with a rebuilt Bun runtime, run the following from the extracted archive with Bun ${Bun.version}.\nChange the executablePath value to the path of your rebuilt Bun runtime.\n\n\`\`\`javascript\nawait Bun.build({\n  entrypoints: ["${hostBundle}"],\n  external: ["@crosscopy/clipboard"],\n  env: "disable",\n  compile: {\n    executablePath: "/path/to/rebuilt/bun",\n    outfile: "bin/sandbox",\n    autoloadDotenv: false,\n    autoloadBunfig: false,\n  },\n});\n\`\`\`\n`,
  );
}

function providerTarget(target: NativeTarget) {
  if (target.platform === "win32") return "win32-x64-msvc";
  if (target.platform === "linux") return `${target.id}-gnu`;
  return target.id;
}

async function includeMicrosandbox(
  target: NativeTarget,
  stage: string,
  testData?: string,
) {
  const triple = providerTarget(target);
  const modules = path.join(repoRoot, "node_modules");
  const destination = path.join(stage, "native/microsandbox");
  await mkdir(path.dirname(destination), { recursive: true });
  await rename(path.join(stage, "dist/microsandbox"), destination);
  await copyFile(
    path.join(modules, "microsandbox/package.json"),
    path.join(destination, "package.json"),
  );
  const name = `@superradcompany/microsandbox-${triple}`;
  const provider = path.join(modules, name);
  if (testData) {
    // Public archives must not redistribute libkrunfw without matching library and kernel sources.
    const { version } = z
      .object({ version: versionSchema })
      .parse(
        JSON.parse(await readFile(path.join(provider, "package.json"), "utf8")),
      );
    const { packages } = z
      .object({ packages: z.record(z.string(), z.unknown()) })
      .parse(
        Bun.JSONC.parse(
          await readFile(path.join(repoRoot, "bun.lock"), "utf8"),
        ),
      );
    const [spec, , , integrity] = z
      .tuple([
        z.literal(`${name}@${version}`),
        z.string(),
        z.unknown(),
        z.string().startsWith("sha512-"),
      ])
      .parse(packages[name]);
    await writeFile(
      path.join(destination, "provider.json"),
      JSON.stringify({
        spec,
        integrity,
        sha256: hashDirectoryContents(provider),
      }),
    );
    await cp(
      provider,
      path.join(
        testData,
        "sandbox",
        "microsandbox",
        version,
        "node_modules",
        name,
      ),
      { recursive: true },
    );
  } else {
    await cp(provider, path.join(destination, "provider"), { recursive: true });
  }
}

async function smokeTestMicrosandbox(
  temp: string,
  local: boolean,
): Promise<void> {
  const root = path.join(temp, "unpacked");
  const entrypoints = [path.join(repoRoot, "scripts/microsandbox-smoke.ts")];
  const binary = path.join(
    root,
    "bin",
    process.platform === "win32" ? "smoke.exe" : "smoke",
  );
  const nodeEntry = path.join(repoRoot, "dist/microsandbox-smoke.js");
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => rm(binary, { force: true }));
  if (local) {
    cleanup.defer(() => rm(nodeEntry, { force: true }));
    await Bun.build({
      entrypoints,
      target: "node",
      outdir: path.dirname(nodeEntry),
      env: "disable",
    });
  }
  await Bun.build({
    entrypoints,
    compile: { outfile: binary, autoloadDotenv: false, autoloadBunfig: false },
    env: "disable",
  });
  const cwd = path.join(temp, "project");
  const home = path.join(temp, "home");
  const env = {
    HOME: home,
    USERPROFILE: home,
    MSB_HOME: path.join(home, "msb"),
    XDG_DATA_HOME: path.join(temp, "provider-data"),
    PATH: "",
    SystemRoot: process.env.SystemRoot,
  };
  for (const [command, args] of [
    [Bun.which("node"), [nodeEntry]],
    [binary, []],
  ] as const) {
    if (!local && args.length) continue;
    if (!command) {
      throw new Error("Node.js is required for the Microsandbox package test.");
    }
    const result = spawnSync(command, args, {
      cwd,
      env,
      encoding: "utf8",
      timeout: 15000,
    });
    if (result.error) {
      throw result.error;
    }
    if (result.status !== 0) {
      throw new Error(
        `Microsandbox smoke test failed: ${result.stderr || result.signal || result.status}`,
      );
    }
    console.error(result.stdout.trim());
  }
}

async function smokeTest(
  archive: string,
  version: string,
  temp: string,
): Promise<void> {
  const root = path.join(temp, "unpacked");
  const cwd = path.join(temp, "project");
  const home = path.join(temp, "home");
  const linkedBin = path.join(temp, "linked-bin");
  await Promise.all(
    [root, cwd, home, linkedBin].map((directory) => mkdir(directory)),
  );
  await writeFile(path.join(cwd, ".env"), "SANDBOX=1\n");
  run(tar(), ["-xf", archive, "-C", root], temp);
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const windows = process.platform === "win32";
  const binary = windows ? executable(root) : path.join(linkedBin, "sandbox");
  if (!windows) await symlink(executable(root), binary);
  const env = {
    HOME: home,
    PATH: linkedBin,
    SANDBOX_CONFIG_DIR: path.join(home, "config"),
    XDG_CONFIG_HOME: path.join(home, "xdg-config"),
    XDG_DATA_HOME: path.join(home, "xdg-data"),
    ...(windows
      ? {
          SystemRoot: systemRoot,
          USERPROFILE: home,
          TEMP: temp,
          TMP: temp,
          APPDATA: home,
        }
      : {}),
  };
  const deadline = performance.now() + 55_000;
  function cli(...args: string[]) {
    const command = ["sandbox", ...args].join(" ");
    console.error(
      `Testing ${chalk.cyan(command)} without Node.js, Bun, or npm on PATH`,
    );
    const timeout = Math.floor(deadline - performance.now());
    if (timeout <= 0) throw new Error("Native smoke test ran out of time");
    const result = spawnSync(binary, args, {
      cwd,
      env,
      encoding: "utf8",
      timeout,
      killSignal: "SIGKILL",
    });
    if (result.error) {
      throw new Error(
        `Could not complete ${command}: ${result.error.message}`,
        {
          cause: result.error,
        },
      );
    }
    if (result.status !== 0) {
      throw new Error(
        `sandbox ${args.join(" ")} exited with ${result.status ?? result.signal}: ${result.stderr || result.stdout}`,
      );
    }
    return result;
  }
  const versionResult = cli("--version");
  if (versionResult.stdout.trim() !== version) {
    throw new Error(
      `Expected Sandbox version ${version}, got stdout ${JSON.stringify(versionResult.stdout)} and stderr ${JSON.stringify(versionResult.stderr)}`,
    );
  }
  cli("--help");
  cli("init", "--project", "--tools", "python");
  if (
    !(await readFile(path.join(cwd, ".sandbox/config.toml"), "utf8")).includes(
      "allow_network",
    )
  ) {
    throw new Error(
      "Sandbox init did not write the project configuration template",
    );
  }
  if (
    !(
      await readFile(path.join(cwd, ".sandbox/docker/Dockerfile"), "utf8")
    ).includes("FROM sandbox-base:")
  ) {
    throw new Error("Sandbox init did not write the project Dockerfile");
  }
  if (!cli("update").stdout.includes("brew upgrade maibornwolff/tap/sandbox")) {
    throw new Error("Standalone Sandbox did not show update instructions");
  }
}

async function pack(
  tarball: string,
  output: string,
  mode: "local" | "release",
): Promise<void> {
  const target = nativeTargets.find(
    ({ platform, arch }) =>
      platform === process.platform && arch === process.arch,
  );
  if (!target)
    throw new Error(
      `Unsupported native target: ${process.platform}-${process.arch}`,
    );
  const temp = await realpath(
    await mkdtemp(path.join(tmpdir(), "sandbox-native-")),
  );
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => rm(temp, { recursive: true, force: true }));
  run(tar(), ["-xf", tarball, "-C", temp], repoRoot);
  const stage = path.join(temp, "package");
  const { version } = packageSchema.parse(
    JSON.parse(await readFile(path.join(stage, "package.json"), "utf8")),
  );
  await access(
    path.join(stage, "dist/runtime/dist/apps/sandbox-container-tools/main.js"),
  );
  const clipboard = path.join(stage, clipboardPath);
  if ("clipboard" in target) {
    await mkdir(path.dirname(clipboard));
    await copyFile(
      path.join(
        repoRoot,
        "node_modules/@crosscopy",
        `clipboard-${target.clipboard}`,
        `clipboard.${target.clipboard}.node`,
      ),
      clipboard,
    );
  }
  await rm(path.join(stage, "bin/sandbox.js"));
  if (mode === "local") {
    for (const file of ["SBOM.cdx.json", "THIRD_PARTY_NOTICES.md"]) {
      await rm(path.join(stage, file), { force: true });
    }
  }
  const includeSdk = target.id !== "darwin-x64";
  if (includeSdk) {
    await includeMicrosandbox(
      target,
      stage,
      mode === "release" ? path.join(temp, "provider-data") : undefined,
    );
  }
  await includeBunNotices(stage);
  const result = await Bun.build({
    entrypoints: [path.join(stage, hostBundle)],
    external: ["@crosscopy/clipboard"],
    env: "disable",
    compile: {
      outfile: executable(stage),
      autoloadDotenv: false,
      autoloadBunfig: false,
    },
  });
  if (!result.success)
    throw new Error(`Native build failed:\n${result.logs.join("\n")}`);
  await mkdir(output, { recursive: true });
  const archive = path.join(output, archiveName(target, version));
  makeArchive(target, stage, archive);
  await smokeTest(archive, version, temp);
  if (includeSdk) {
    await smokeTestMicrosandbox(temp, mode === "local");
  }
  const manifest: NativeCandidate = {
    target: target.id,
    version,
    sha256: await sha256(archive),
  };
  await writeFile(
    path.join(output, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  console.error(`Validated ${chalk.cyan(path.basename(archive))}`);
  if (mode === "local") {
    const installation = path.join(output, "unpacked");
    await cp(path.join(temp, "unpacked"), installation, { recursive: true });
    console.log(`Run ${chalk.cyan(executable(installation))}`);
  }
}

async function buildLocal(): Promise<void> {
  const temp = await mkdtemp(path.join(tmpdir(), "sandbox-native-input-"));
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => rm(temp, { recursive: true, force: true }));
  const tarball = path.join(temp, "package.tgz");
  run(
    process.execPath,
    ["pm", "pack", "--ignore-scripts", "--filename", tarball],
    repoRoot,
  );
  await pack(tarball, path.join(repoRoot, "dist", "native"), "local");
}

async function main(args: string[]): Promise<void> {
  const [mode, first, second] = args;
  if (mode === "local" && args.length === 1) {
    await buildLocal();
  } else if (mode === "matrix" && args.length === 1) {
    console.log(
      JSON.stringify({
        include: nativeTargets.map(({ id, runner, platform }) => ({
          id,
          runner,
          platform,
        })),
      }),
    );
  } else if (mode === "pack" && args.length === 3 && first && second) {
    await pack(path.resolve(first), path.resolve(second), "release");
  } else if (mode === "collect" && args.length === 2 && first) {
    await collectNativeCandidates({
      directory: path.join(repoRoot, ".release/native"),
      releaseDirectory: path.join(repoRoot, ".release"),
      version: versionSchema.parse(first),
    });
  } else if (mode === "local-formula" && args.length === 3 && first && second) {
    await writeLocalFormula(path.resolve(first), path.resolve(second));
  } else {
    throw new Error(
      "Usage: bun scripts/native-release.ts local | matrix | pack NPM_TARBALL DIRECTORY | collect VERSION | local-formula DIRECTORY FORMULA",
    );
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error);
    process.exitCode =
      error instanceof ReleaseCommandError ? error.exitCode : 1;
  });
}
