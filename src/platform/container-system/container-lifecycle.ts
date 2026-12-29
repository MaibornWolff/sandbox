import * as fs from "node:fs";
import path from "node:path";
import { getSandboxEnvironment } from "#platform/environment/index.js";
import { getProcessManager } from "#platform/process/index.js";
import { getTerminal } from "#platform/terminal/index.js";
import { isFileNotFoundError } from "#shared/errors/index.js";
import { executeContainerCommand } from "./command.js";
import {
  CONTAINER_READY_FILE,
  CONTAINER_SESSIONS_DIRECTORY,
  CONTAINER_START_FAILED_FILE,
  CONTAINER_START_PHASE_FILE,
} from "./container-paths.js";

const CONTAINER_MOUNTS_FILE = "/proc/mounts";

const SESSION_CONTROL_DIRECTORY_NAME = ".controls";

export function getSessionControlMarkerDirectory(): string {
  return `${CONTAINER_SESSIONS_DIRECTORY}/${SESSION_CONTROL_DIRECTORY_NAME}`;
}

function containerPath(absolutePath: string): string {
  return path.join(
    getSandboxEnvironment().filesystemRoot,
    absolutePath.replace(/^\/+/, ""),
  );
}

function persistentDiskMounts(): string[] {
  return JSON.parse(
    getSandboxEnvironment().variables.SANDBOX_DISK_MOUNTS ?? "[]",
  );
}

export async function syncGuestStorage(
  includeEngineDisk: boolean,
): Promise<void> {
  const disks = persistentDiskMounts();
  if (includeEngineDisk) disks.push("/var/lib/sandbox-engine");
  if (disks.length)
    await executeContainerCommand("/usr/bin/sync", ["-f", ...disks]);
}

export function reportSupervisorStatus(code: number): void {
  const target = getSandboxEnvironment().variables.SANDBOX_SUPERVISOR_STATUS;
  if (target === undefined) return;
  if (
    target !== "/run/sb-supervisor.status" ||
    !Number.isInteger(code) ||
    code < 0 ||
    code > 255
  ) {
    throw new Error("Invalid Microsandbox supervisor status.");
  }
  const fd = fs.openSync(
    containerPath(target),
    fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const file = fs.fstatSync(fd);
    if (!file.isFile() || file.size !== 0) {
      throw new Error("Expected an empty Microsandbox supervisor status file.");
    }
    fs.writeFileSync(fd, String(code));
  } finally {
    fs.closeSync(fd);
  }
}

export function prepareContainerState(): void {
  clearContainerReady();
  fs.rmSync(containerPath(CONTAINER_START_PHASE_FILE), { force: true });
  fs.rmSync(containerPath(CONTAINER_START_FAILED_FILE), { force: true });
  fs.mkdirSync(path.dirname(containerPath(CONTAINER_READY_FILE)), {
    recursive: true,
  });
  const sessionsDirectory = containerPath(CONTAINER_SESSIONS_DIRECTORY);
  fs.mkdirSync(sessionsDirectory, { recursive: true });
  // A host connection can create its control marker before this initialization.
  for (const marker of fs.readdirSync(sessionsDirectory)) {
    if (marker === SESSION_CONTROL_DIRECTORY_NAME) continue;
    fs.rmSync(path.join(sessionsDirectory, marker), {
      recursive: true,
      force: true,
    });
  }
}

function decodeMountPath(value: string): string {
  return value.replace(/\\040/g, " ").replace(/\\011/g, "\t");
}

/** @testonly */
export function getMountOwnershipTargets(
  mounts: string,
  ownedRoots: readonly string[],
  disks: readonly string[] = [],
): readonly string[] {
  const targets = new Set<string>();
  for (const line of mounts.split(/\r?\n/)) {
    const mountPoint = line.trim().split(/\s+/)[1];
    if (!mountPoint) continue;
    let current = decodeMountPath(mountPoint);
    const ownedRoot = ownedRoots.find(
      (root) => current === root || current.startsWith(`${root}/`),
    );
    if (!ownedRoot) {
      if (disks.includes(current)) targets.add(current);
      continue;
    }
    targets.add(current);
    current = path.posix.dirname(current);
    while (current !== ownedRoot && current.startsWith(`${ownedRoot}/`)) {
      targets.add(current);
      current = path.posix.dirname(current);
    }
    targets.add(ownedRoot);
  }
  return [...targets];
}

export function repairMountOwnership(): readonly string[] {
  const environment = getSandboxEnvironment();
  const owner = fs.statSync(environment.homeDirectory);
  const targets = getMountOwnershipTargets(
    fs.readFileSync(containerPath(CONTAINER_MOUNTS_FILE), "utf8"),
    [environment.homeDirectory],
    persistentDiskMounts(),
  );
  for (const target of targets) {
    try {
      const current = fs.lstatSync(target);
      if (current.uid !== owner.uid || current.gid !== owner.gid) {
        fs.lchownSync(target, owner.uid, owner.gid);
      }
    } catch {
      // Some runtime-managed mounts cannot be re-owned.
    }
  }
  return targets;
}

export function writeSshProxyConfiguration(): void {
  const configurationDirectory = containerPath("/etc/ssh/ssh_config.d");
  fs.mkdirSync(configurationDirectory, { recursive: true });
  fs.writeFileSync(
    path.join(configurationDirectory, "50-sandbox-proxy.conf"),
    renderSshProxyConfiguration(),
  );
}

/** @testonly */
export function renderSshProxyConfiguration(): string {
  return `Host 127.* localhost 10.* 172.16.* 172.17.* 172.18.* 172.19.* 172.2?.* 172.3?.* 192.168.*
    ProxyCommand none

Host *
    ProxyCommand socat - PROXY:127.0.0.1:%h:%p,proxyport=8888
`;
}

export function parseIdeBridgePort(
  value: string | undefined,
): number | undefined {
  if (value === undefined || value === "") return undefined;
  if (!/^\d+$/.test(value))
    throw new Error(`Invalid IDE bridge port: ${value}`);
  const port = Number(value);
  if (port < 10_000 || port > 65_535) {
    throw new Error(`Invalid IDE bridge port: ${value}`);
  }
  return port;
}

/** @lintignore Public semantic IDE bridge lifecycle. */
export interface IdeBridgeLifecycle {
  readonly failure: Promise<Error>;
}

export function startIdeBridge(
  port: number,
  hostAccessName: string,
): IdeBridgeLifecycle {
  const child = getProcessManager().start({
    name: "ide-bridge",
    command: "/usr/bin/socat",
    args: [
      `TCP-LISTEN:${port},bind=127.0.0.1,fork,reuseaddr`,
      `TCP:${hostAccessName}:${port}`,
    ],
    lifetime: "application",
    interaction: { mode: "non-interactive" },
    stdio: "ignore",
  });
  const failure = child.result.then(
    (result) =>
      new Error(
        result.signal
          ? `ide-bridge exited with signal ${result.signal}`
          : `ide-bridge exited with code ${result.exitCode}`,
      ),
    (error: unknown) => new Error("ide-bridge failed", { cause: error }),
  );
  return { failure };
}

export function markContainerReady(): void {
  fs.closeSync(fs.openSync(containerPath(CONTAINER_READY_FILE), "a"));
  fs.rmSync(containerPath(CONTAINER_START_PHASE_FILE), { force: true });
}

export function clearContainerReady(): void {
  fs.rmSync(containerPath(CONTAINER_READY_FILE), { force: true });
}

export function markContainerStartHooks(): void {
  fs.closeSync(fs.openSync(containerPath(CONTAINER_START_PHASE_FILE), "a"));
}

export function markContainerStartupFailed(): void {
  fs.closeSync(fs.openSync(containerPath(CONTAINER_START_FAILED_FILE), "a"));
  fs.rmSync(containerPath(CONTAINER_START_PHASE_FILE), { force: true });
}

/** @lintignore Public container session activity model. */
export interface SessionActivity {
  readonly markerSeen: boolean;
  readonly active: boolean;
}

interface SessionProcesses {
  readonly markerSeen: boolean;
  readonly activeSessions: readonly {
    readonly pid: number;
    readonly markerPath: string;
  }[];
}

function sessionProcessState(pid: number): "active" | "missing" | "zombie" {
  try {
    const stat = fs.readFileSync(containerPath(`/proc/${pid}/stat`), "utf8");
    const processState = stat.slice(stat.lastIndexOf(")") + 1).trimStart()[0];
    return processState === "Z" ? "zombie" : "active";
  } catch (error) {
    if (isFileNotFoundError(error)) {
      return "missing";
    }
    throw error;
  }
}

function readSessionMarker(markerPath: string): fs.Stats | null {
  try {
    return fs.statSync(markerPath);
  } catch (error) {
    if (isFileNotFoundError(error)) return null;
    throw error;
  }
}

function inspectSessionProcesses(
  directory = containerPath(CONTAINER_SESSIONS_DIRECTORY),
): SessionProcesses {
  let markerSeen = false;
  const activeSessions: Array<{ pid: number; markerPath: string }> = [];
  for (const marker of fs.readdirSync(directory)) {
    const markerPath = path.join(directory, marker);
    const info = readSessionMarker(markerPath);
    if (!info) continue;
    if (info.isDirectory() && marker === SESSION_CONTROL_DIRECTORY_NAME) {
      const controls = inspectSessionProcesses(markerPath);
      markerSeen ||= controls.markerSeen;
      activeSessions.push(...controls.activeSessions);
      continue;
    }
    if (!info.isFile()) continue;
    markerSeen = true;
    const pid = Number(marker);
    if (Number.isInteger(pid) && sessionProcessState(pid) === "active") {
      activeSessions.push({ pid, markerPath });
    } else {
      fs.rmSync(markerPath, { force: true });
    }
  }
  return { markerSeen, activeSessions };
}

export function inspectSessionActivity(): SessionActivity {
  const sessions = inspectSessionProcesses();
  return {
    markerSeen: sessions.markerSeen,
    active: sessions.activeSessions.length > 0,
  };
}

export async function terminateContainerSessions(
  signal: NodeJS.Signals,
): Promise<void> {
  const manager = getProcessManager();
  const sessions: Array<{
    readonly pid: number;
    readonly captured: NonNullable<ReturnType<typeof manager.capture>>;
  }> = [];
  const failures: Error[] = [];
  for (const { pid, markerPath } of inspectSessionProcesses().activeSessions) {
    try {
      const captured = manager.capture({ name: `session ${pid}`, pid });
      if (captured) sessions.push({ pid, captured });
      else {
        fs.rmSync(markerPath, { force: true });
      }
    } catch (error) {
      failures.push(
        new Error(`Failed to capture session ${pid} safely.`, { cause: error }),
      );
    }
  }
  const outcomes = await Promise.allSettled(
    sessions.map(({ captured }) => captured.stop({ signal })),
  );
  for (const [index, outcome] of outcomes.entries()) {
    if (outcome.status === "fulfilled") continue;
    const session = sessions[index];
    failures.push(
      new Error(`Failed to terminate session ${session?.pid ?? "unknown"}.`, {
        cause: outcome.reason,
      }),
    );
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(
      failures,
      "Failed to terminate container sessions.",
    );
  }
}

export async function runSettingsApplyAsSandbox(
  signal: AbortSignal,
): Promise<void> {
  const output = await executeContainerCommand(
    "/usr/sbin/gosu",
    ["sandbox", "/usr/local/bin/sandbox-container-tools", "settings", "apply"],
    { signal },
  );
  if (output.trim()) getTerminal().stdout.write(`${output.trimEnd()}\n`);
}
