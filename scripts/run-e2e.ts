import { spawn } from "node:child_process";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { getE2eRuntime } from "../tests/e2e/utils/runtime.js";

const USAGE =
  "Usage: bun scripts/run-e2e.ts [--extended] [--runtime docker|podman|apple-container|microsandbox] [--file NAME.test.ts] [--test-name-pattern REGEX] [--timeout MS] [--binary /path/to/bin/sandbox]";

interface E2eCommand {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

interface E2eRuntimeSnapshot extends AsyncDisposable {
  readonly root: string;
  readonly binaryPath: string;
}

interface RunE2eOptions {
  readonly repoRoot: string;
  readonly suite: "core" | "extended";
  readonly runtime?: string;
  readonly file?: string;
  readonly testNamePattern?: string;
  readonly timeout?: string;
  readonly binary?: string;
}

async function runCommand(command: E2eCommand): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, [...command.args], {
      cwd: command.cwd,
      env: { ...process.env, ...command.env },
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? 1));
  });
}

async function createE2eRuntimeSnapshot(
  repoRoot: string,
  vm: boolean,
): Promise<E2eRuntimeSnapshot> {
  const tempRoot = path.join(repoRoot, "test-tmp");
  await mkdir(tempRoot, { recursive: true });
  const root = await mkdtemp(path.join(tempRoot, "e2e-runtime-"));
  const files = ["docker", "templates"];
  if (vm) {
    files.push("node_modules/microsandbox", "node_modules/@superradcompany");
  }
  await Promise.all([
    chmod(root, 0o755),
    ...files.map((entry) =>
      cp(path.join(repoRoot, entry), path.join(root, entry), {
        recursive: true,
        dereference: true,
      }),
    ),
    cp(path.join(repoRoot, "package.json"), path.join(root, "package.json")),
  ]).catch(async (error: unknown) => {
    await rm(root, { recursive: true, force: true });
    throw error;
  });
  const binaryPath = path.join(root, "dist", "apps", "sandbox", "main.js");

  return {
    root,
    binaryPath,
    async [Symbol.asyncDispose]() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

function testEnvironment(
  snapshot: E2eRuntimeSnapshot | undefined,
  nativeBinary: string | undefined,
): E2eCommand["env"] {
  const binary = nativeBinary ?? snapshot?.binaryPath;
  if (!binary) throw new Error("Missing Sandbox test binary");
  return {
    SANDBOX_BIN: binary,
    SANDBOX_RUNTIME_ROOT: nativeBinary
      ? path.dirname(path.dirname(nativeBinary))
      : snapshot?.root,
    SANDBOX_TEST_JS_ENTRY: snapshot?.binaryPath,
    SANDBOX_TEST_NATIVE: nativeBinary ? "1" : "0",
  };
}

async function makeStoreDirectoriesWritable(directory: string): Promise<void> {
  await chmod(directory, 0o700);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      await makeStoreDirectoriesWritable(path.join(directory, entry.name));
    }
  }
}

export async function createVmStore() {
  const base = process.platform === "win32" ? tmpdir() : "/tmp";
  const root = await realpath(await mkdtemp(path.join(base, "sb-e2e-")));
  const store = path.join(root, "msb");
  return {
    root,
    async [Symbol.asyncDispose]() {
      const guests = await readdir(path.join(store, "sandboxes")).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return [];
          throw error;
        },
      );
      if (guests.length) {
        throw new Error(
          `Microsandbox guests remain. Inspect the test store at ${root}.`,
        );
      }
      try {
        await rm(root, { recursive: true, force: true });
      } catch (error) {
        if (
          !(
            error instanceof Error &&
            "code" in error &&
            (error.code === "EACCES" || error.code === "ENOTEMPTY")
          )
        )
          throw error;
        await makeStoreDirectoriesWritable(root);
        await rm(root, { recursive: true, force: true });
      }
    },
  };
}

async function runE2e(options: RunE2eOptions): Promise<number> {
  const runtime = options.runtime ?? getE2eRuntime();
  const vm = runtime === "microsandbox";
  const nativeBinary = options.binary
    ? await realpath(options.binary)
    : undefined;
  // The fake host clipboard fixture imports the interpreted application.
  const needsSnapshot =
    !nativeBinary || !options.file || options.file === "clipboard.test.ts";
  await using snapshot = needsSnapshot
    ? await createE2eRuntimeSnapshot(options.repoRoot, vm)
    : undefined;
  if (snapshot) {
    const buildExitCode = await runCommand({
      args: ["run", "build"],
      cwd: options.repoRoot,
      env: { SANDBOX_BUILD_DIR: path.join(snapshot.root, "dist") },
    });
    if (buildExitCode !== 0) return buildExitCode;
  }
  await using store = vm ? await createVmStore() : undefined;
  const suitePath = options.suite === "extended" ? "e2e-extended" : "e2e";
  return await runCommand({
    args: [
      "test",
      `--timeout=${options.timeout ?? (vm ? "600000" : "30000")}`,
      ...(options.testNamePattern === undefined
        ? []
        : [`--test-name-pattern=${options.testNamePattern}`]),
      `./tests/${suitePath}/${options.file ?? ""}`,
    ],
    cwd: options.repoRoot,
    env: {
      SANDBOX_TEST_RUNTIME: runtime,
      SANDBOX_TEST_VM_ROOT: store?.root,
      ...testEnvironment(snapshot, nativeBinary),
      SANDBOX_E2E_EXTENDED: options.suite === "extended" ? "1" : "0",
    },
  });
}

if (import.meta.main) {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const { values } = parseArgs({
    options: {
      extended: { type: "boolean" },
      runtime: { type: "string" },
      file: { type: "string" },
      "test-name-pattern": { type: "string" },
      timeout: { type: "string" },
      binary: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help) {
    console.log(USAGE);
  } else {
    const { extended, runtime, file, timeout, binary } = values;
    if (
      runtime !== undefined &&
      !["docker", "podman", "apple-container", "microsandbox"].includes(runtime)
    ) {
      throw new Error(`Unsupported end-to-end test runtime: ${runtime}`);
    }
    if (file !== undefined && !/^[\w-]+\.test\.ts$/.test(file)) {
      throw new Error(
        "--file requires an end-to-end test filename, such as network.test.ts",
      );
    }
    if (timeout !== undefined && !/^[1-9]\d*$/.test(timeout)) {
      throw new Error("--timeout requires a positive integer in milliseconds");
    }
    process.exitCode = await runE2e({
      repoRoot,
      suite: extended ? "extended" : "core",
      runtime,
      file,
      testNamePattern: values["test-name-pattern"],
      timeout,
      binary,
    });
  }
}
