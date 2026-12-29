import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { getExitCodeForSignal } from "#platform/process/index.js";
import {
  buildTerminalCommandArgs,
  createE2eGlobalConfig,
  type SandboxResult,
  sanitizeSandboxOutput,
} from "#test/e2e-sandbox-helpers.js";

export { assertSandboxSuccess } from "#test/e2e-sandbox-helpers.js";

import { findExecutable } from "./executable.js";
import { log, logError, logLines } from "./log.js";
import { getE2eRuntime, stageVmProvider } from "./runtime.js";

const SANDBOX_BIN = resolve(
  process.env.SANDBOX_BIN ?? "./dist/apps/sandbox/main.js",
);

interface SandboxOptions {
  binary?: string;
  cwd?: string;
  timeoutSeconds?: number;
  env?: Readonly<Record<string, string>>;
}

interface SandboxExecOptions {
  cwd?: string;
  stdin?: string;
  timeoutSeconds?: number;
  env?: Readonly<Record<string, string | undefined>>;
}

interface SandboxCommandInteraction {
  readonly result: Promise<SandboxResult>;
  sendSignal(signal: NodeJS.Signals): void;
  /** Resolves with the stdout that the command has written so far. */
  waitForOutput(expected: string, timeoutSeconds?: number): Promise<string>;
}

const DEFAULT_TIMEOUT = 20;

const NODE_CAPTURE_SCRIPT = `
const { spawn } = require("node:child_process");
const { closeSync, openSync, writeSync } = require("node:fs");
const { constants } = require("node:os");
const [stdinPath, stdoutPath, stderrPath, executable, ...args] = process.argv.slice(1);
const input = openSync(stdinPath, "r");
const output = openSync(stdoutPath, "w");
const errorOutput = openSync(stderrPath, "w");
const child = spawn(executable, args, {
  stdio: [input, output, errorOutput],
  windowsHide: true,
});
let failed = false;
child.once("error", (error) => {
  failed = true;
  writeSync(errorOutput, String(error) + "\\n");
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}
child.once("close", (exitCode, signal) => {
  closeSync(input);
  closeSync(output);
  closeSync(errorOutput);
  const signalNumber = signal ? constants.signals[signal] : undefined;
  process.exitCode = failed
    ? 1
    : exitCode ?? (typeof signalNumber === "number" ? 128 + signalNumber : 1);
});
`;

function spawnCapturedProcess(options: {
  readonly command: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly input?: string;
  readonly outputDirectory: string;
}) {
  const [executable, ...args] = options.command;
  if (!executable) throw new Error("Cannot start an empty E2E command.");
  const processDirectory = mkdtempSync(
    join(options.outputDirectory, "process-"),
  );
  const stdinPath = join(processDirectory, "stdin");
  const stdoutPath = join(processDirectory, "stdout");
  const stderrPath = join(processDirectory, "stderr");
  writeFileSync(stdinPath, options.input ?? "");
  writeFileSync(stdoutPath, "");
  writeFileSync(stderrPath, "");

  // Bun cannot create child stdio descriptors after sandbox escape, so Node owns them.
  const child = spawn(
    nodeBin,
    [
      "--eval",
      NODE_CAPTURE_SCRIPT,
      "--",
      stdinPath,
      stdoutPath,
      stderrPath,
      executable,
      ...args,
    ],
    {
      cwd: options.cwd,
      env: options.env,
      stdio: "inherit",
    },
  );
  const exited = new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (exitCode, signal) => {
      resolve(exitCode ?? (signal ? getExitCodeForSignal(signal) : 1));
    });
  });

  return {
    child,
    exited,
    readOutput: () => ({
      stdout: readFileSync(stdoutPath, "utf8"),
      stderr: readFileSync(stderrPath, "utf8"),
    }),
  };
}

function startSandboxCommand(options: {
  readonly binary: string;
  readonly args: string[];
  readonly cwd: string;
  readonly configDir: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly defaultTimeout: number;
  readonly execOptions: SandboxExecOptions;
}): SandboxCommandInteraction {
  const timeout = options.execOptions.timeoutSeconds ?? options.defaultTimeout;
  const command = ["sandbox", ...options.args];
  log(
    `→ ${command.join(" ")} (controlled, cwd: ${options.cwd}, timeout: ${timeout}s)`,
  );
  const startedAt = performance.now();
  const proc = spawnCapturedProcess({
    command: [options.binary, ...options.args],
    cwd: options.cwd,
    env: {
      ...process.env,
      ...options.env,
      ...options.execOptions.env,
      SANDBOX_TRUST_ALL: "1",
      SANDBOX_CONFIG_DIR: options.configDir,
    },
    input: options.execOptions.stdin,
    outputDirectory: options.configDir,
  });

  const timeoutHandle = setTimeout(
    () => proc.child.kill("SIGKILL"),
    timeout * 1_000,
  );
  const result = proc.exited.then((exitCode) => {
    clearTimeout(timeoutHandle);
    const elapsed = ((performance.now() - startedAt) / 1000).toFixed(1);
    const { stdout: rawStdout, stderr: rawStderr } = proc.readOutput();
    const commandResult: SandboxResult = {
      command,
      stdout: sanitizeSandboxOutput(rawStdout),
      stderr: sanitizeSandboxOutput(rawStderr),
      rawStdout,
      rawStderr,
      exitCode,
    };
    log(`← exit=${exitCode} (${elapsed}s)`);
    return commandResult;
  });

  return {
    result,
    sendSignal(signal): void {
      proc.child.kill(signal);
    },
    async waitForOutput(expected, timeoutSeconds = timeout): Promise<string> {
      const deadline = Date.now() + timeoutSeconds * 1_000;
      while (Date.now() < deadline) {
        const { stdout, stderr } = proc.readOutput();
        if (`${stdout}\n${stderr}`.includes(expected)) return stdout;
        const completed = await Promise.race([
          result.then(() => true),
          Bun.sleep(50).then(() => false),
        ]);
        if (completed) break;
      }
      const { stdout, stderr } = proc.readOutput();
      throw new Error(
        `Timed out waiting for ${JSON.stringify(expected)} from ${command.join(" ")}.\nstdout:\n${stdout}\nstderr:\n${stderr}`,
      );
    },
  };
}

function resolveNodeBin(): string {
  const nodePath = findExecutable("node");
  if (nodePath) return nodePath;

  throw new Error("node command not found. Install Node.js 24 and retry.");
}

function resolveTimeoutBin(): string {
  const timeoutPath = findExecutable("timeout");
  if (timeoutPath) return timeoutPath;

  const gtimeoutPath = findExecutable("gtimeout");
  if (gtimeoutPath) return gtimeoutPath;

  throw new Error(
    "timeout command not found. Install coreutils (provides timeout/gtimeout) and retry.",
  );
}

const nodeBin = resolveNodeBin();

const timeoutBin = resolveTimeoutBin();

function resolveTerminalBin(): string {
  const scriptPath = findExecutable("script");
  if (scriptPath) return scriptPath;

  throw new Error(
    "script command not found. Install util-linux (provides script) and retry terminal E2E tests.",
  );
}

function createIsolatedHome(configDir: string): string {
  const homeDir = join(configDir, "home");
  for (const relativePath of [".agents/skills", ".claude/ide", ".codex"]) {
    mkdirSync(join(homeDir, relativePath), { recursive: true });
  }
  writeFileSync(join(homeDir, ".codex/auth.json"), "{}\n");
  return homeDir;
}

function preservePodmanConnection(
  runtime: string | undefined,
): Readonly<Record<string, string>> {
  if (
    runtime !== undefined &&
    runtime !== "podman" &&
    runtime !== "microsandbox"
  ) {
    return {};
  }
  if (process.env.PODMAN_CONNECTIONS_CONF !== undefined) return {};

  const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  const connectionFile = resolve(
    configHome,
    "containers/podman-connections.json",
  );
  return existsSync(connectionFile)
    ? { PODMAN_CONNECTIONS_CONF: connectionFile }
    : {};
}

function vmEnvironment(
  runtime: string | undefined,
  dataHome?: string,
): Record<string, string> {
  if (runtime !== "microsandbox") return {};
  const root = process.env.SANDBOX_TEST_VM_ROOT;
  if (!root) {
    throw new Error(
      "Use bun run test:e2e:microsandbox for an isolated VM store.",
    );
  }
  const data = dataHome ?? join(root, "data");
  stageVmProvider(data);
  const env: Record<string, string> = {
    MSB_HOME: join(root, "msb"),
    XDG_DATA_HOME: data,
  };
  // The isolated HOME hides Podman machine metadata from builder discovery.
  if (
    process.platform === "darwin" &&
    !process.env.CONTAINER_HOST &&
    !process.env.CONTAINER_CONNECTION
  ) {
    const socket = join(
      process.env.XDG_DATA_HOME ?? join(homedir(), ".local/share"),
      "containers/podman/machine/podman.sock",
    );
    if (existsSync(socket)) {
      env.CONTAINER_HOST = `unix://${socket}`;
    }
  }
  return env;
}

export async function executeSandbox(options: {
  binary: string;
  args: string[];
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  outputDirectory: string;
  timeoutSeconds: number;
  terminal?: boolean;
  input?: string;
  expectedExitCode?: number;
}): Promise<SandboxResult> {
  const {
    binary,
    args: sandboxArgs,
    cwd,
    terminal,
    timeoutSeconds: timeout,
  } = options;
  const commandArgs = [timeoutBin];
  // Keep interactive children in the terminal's foreground process group.
  if (terminal) commandArgs.push("--foreground");
  commandArgs.push(String(timeout), binary, ...sandboxArgs);
  const allArgs = terminal
    ? buildTerminalCommandArgs({
        scriptPath: resolveTerminalBin(),
        commandArgs,
        platform: process.platform,
      })
    : commandArgs;

  log(
    `→ sandbox ${sandboxArgs.join(" ")} (${terminal ? "terminal, " : ""}cwd: ${cwd}, timeout: ${timeout}s)`,
  );
  const start = performance.now();

  const proc = spawnCapturedProcess({
    command: allArgs,
    cwd,
    env: options.env,
    input: options.input,
    outputDirectory: options.outputDirectory,
  });

  const exitCode = await proc.exited;
  const { stdout: stdoutBuf, stderr: stderrBuf } = proc.readOutput();
  const elapsed = ((performance.now() - start) / 1000).toFixed(1);

  const result: SandboxResult = {
    command: ["sandbox", ...sandboxArgs],
    stdout: sanitizeSandboxOutput(stdoutBuf),
    stderr: sanitizeSandboxOutput(stderrBuf),
    rawStdout: stdoutBuf,
    rawStderr: stderrBuf,
    exitCode,
  };

  if (exitCode !== (options.expectedExitCode ?? 0)) {
    logError(`✗ exit=${exitCode} (${elapsed}s)`);
    logLines("stderr", result.rawStderr);
    logLines("stdout", result.rawStdout);
  } else {
    log(`✓ exit=${exitCode} (${elapsed}s)`);
  }

  return result;
}

export function createSandbox(opts?: SandboxOptions) {
  const cwd = opts?.cwd ?? process.cwd();
  const runtime = getE2eRuntime();
  const defaultTimeout =
    opts?.timeoutSeconds ??
    (runtime === "microsandbox" ? 120 : DEFAULT_TIMEOUT);

  // Keep bind-mounted fixtures under the E2E project. Colima shares
  // project paths but does not necessarily share the host OS temp directory.
  const configDir = mkdtempSync(join(cwd, ".sandbox-test-config-"));
  const homeDir = createIsolatedHome(configDir);
  const dockerConfigDir =
    opts?.env?.DOCKER_CONFIG ??
    process.env.DOCKER_CONFIG ??
    (process.env.HOME ? join(process.env.HOME, ".docker") : undefined);

  const podmanEnvironment = preservePodmanConnection(runtime);

  const templateConfigPath = process.env.SANDBOX_RUNTIME_ROOT
    ? resolve(process.env.SANDBOX_RUNTIME_ROOT, "templates/config.toml")
    : resolve(__dirname, "../../../templates/config.toml");
  createE2eGlobalConfig({
    templatePath: templateConfigPath,
    configPath: join(configDir, "config.toml"),
    runtime,
    appleDns: process.env.SANDBOX_TEST_APPLE_DNS,
  });

  const binary = opts?.binary ?? SANDBOX_BIN;
  const sandboxEnvironment = {
    ...vmEnvironment(runtime, opts?.env?.XDG_DATA_HOME),
    ...podmanEnvironment,
    ...opts?.env,
    ...(dockerConfigDir ? { DOCKER_CONFIG: dockerConfigDir } : {}),
    HOME: homeDir,
  };

  async function execute(
    args: string[],
    execOptions: SandboxExecOptions,
    terminal: boolean,
  ): Promise<SandboxResult> {
    return executeSandbox({
      binary,
      args,
      cwd: execOptions.cwd ?? cwd,
      terminal,
      timeoutSeconds: execOptions.timeoutSeconds ?? defaultTimeout,
      env: {
        ...process.env,
        ...sandboxEnvironment,
        SANDBOX_TRUST_ALL: "1",
        ...execOptions.env,
        SANDBOX_CONFIG_DIR: configDir,
      },
      input: execOptions.stdin,
      outputDirectory: configDir,
    });
  }

  function exec(
    args: string[],
    execOptions: SandboxExecOptions = {},
  ): Promise<SandboxResult> {
    return execute(args, execOptions, false);
  }

  function start(
    args: string[],
    execOptions: SandboxExecOptions = {},
  ): SandboxCommandInteraction {
    return startSandboxCommand({
      binary,
      args,
      cwd: execOptions.cwd ?? cwd,
      configDir,
      env: sandboxEnvironment,
      defaultTimeout,
      execOptions,
    });
  }

  function execTerminal(args: string[]): Promise<SandboxResult> {
    return execute(args, {}, true);
  }

  return {
    configDir,
    exec,
    execTerminal,
    fixtureProcess: {
      binary,
      cwd,
      env: {
        ...process.env,
        ...sandboxEnvironment,
        SANDBOX_TRUST_ALL: "1",
        SANDBOX_CONFIG_DIR: configDir,
        TERM: "xterm-256color",
      },
    },
    start,

    run(...cmd: string[]): Promise<SandboxResult> {
      return exec(["run", "--", ...cmd]);
    },

    runFullNetwork(...cmd: string[]): Promise<SandboxResult> {
      return exec(["--full-network", "run", "--", ...cmd]);
    },

    networkLogs(...args: string[]): Promise<SandboxResult> {
      return exec(["network", "logs", ...args]);
    },

    build(timeoutSeconds = 300): Promise<SandboxResult> {
      return exec(["build"], { timeoutSeconds });
    },

    stop(): Promise<SandboxResult> {
      return exec(["stop", "--force"], { timeoutSeconds: 30 });
    },
  };
}

export type SandboxInstance = ReturnType<typeof createSandbox>;
