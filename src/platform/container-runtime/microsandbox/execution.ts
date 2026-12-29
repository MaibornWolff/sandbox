import { once } from "node:events";
import { PassThrough } from "node:stream";
import type { ExecHandle, Sandbox } from "microsandbox";
import { getClock, waitWithTimeout } from "#platform/clock/index.js";
import { getProcessManager } from "#platform/process/index.js";
import { getTerminal } from "#platform/terminal/index.js";
import type {
  SandboxExecProcess,
  SandboxExecSpec,
  SandboxLogFollowRequest,
  SandboxLogSubscription,
  TerminalSessionOptions,
} from "../sandbox-contract.js";
import { logFile } from "./launch.js";

type Options = Parameters<Parameters<Sandbox["execWith"]>[1]>[0];

function command(spec: SandboxExecSpec) {
  const [cmd, ...args] = spec.command;
  if (!cmd) {
    throw new Error("Missing Microsandbox command.");
  }
  return {
    cmd,
    configure: (b: Options) => {
      b = b.args(args).envs({ ...spec.environment });
      if (spec.workingDirectory) {
        b = b.cwd(spec.workingDirectory);
      }
      if (spec.user) {
        b = b.user(spec.user);
      }
      return b;
    },
  };
}

export async function execute(
  vm: Sandbox,
  spec: SandboxExecSpec,
  timeoutMs?: number,
) {
  const { cmd, configure } = command(spec);
  const result = await vm.execWith(cmd, (b) => {
    const request = configure(b).stdinNull();
    return timeoutMs === undefined
      ? request
      : request.timeoutMilliseconds(timeoutMs);
  });
  return {
    exitCode: result.code,
    stdout: result.stdout(),
    stderr: result.stderr(),
  };
}

export async function consume(
  handle: ExecHandle,
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
) {
  for await (const event of handle) {
    if (event.kind === "exited") return { exitCode: event.code };
    if (event.kind === "started") continue;
    const stream = event.kind === "stdout" ? stdout : stderr;
    if (!stream.write(event.data)) {
      await once(stream, "drain");
    }
  }
  return { exitCode: (await handle.wait()).code };
}

async function closeInput(input: AsyncDisposable) {
  try {
    await input[Symbol.asyncDispose]();
  } catch (error) {
    // The guest may close its end first during shutdown.
    if (
      !(error instanceof Error) ||
      error.message !== "runtime error: execution stdin closed"
    ) {
      throw error;
    }
  }
}

export async function open(
  vm: Sandbox,
  spec: SandboxExecSpec,
): Promise<SandboxExecProcess> {
  const { cmd, configure } = command(spec);
  const handle = await vm.execStreamWith(cmd, (b) => configure(b).stdinPipe());
  await using opening = new AsyncDisposableStack();
  opening.use(handle);
  const input = await handle.takeStdin();
  if (!input) {
    throw new Error("Microsandbox did not open control input.");
  }
  const resources = opening.move();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let done = false;
  const completion = consume(handle, stdout, stderr).finally(() => {
    done = true;
    stdout.end();
    stderr.end();
  });
  void completion.catch(() => undefined);
  return {
    stdout,
    stderr,
    completion,
    async [Symbol.asyncDispose]() {
      try {
        if (!done) {
          stdout.resume();
          stderr.resume();
          await closeInput(input);
          const result = await waitWithTimeout(completion, {
            clock: getClock(),
            milliseconds: 5000,
          });
          if (!result.completed) {
            await handle.signal(9);
          }
        }
      } finally {
        await resources.disposeAsync();
        await completion;
      }
    },
  };
}

export function linuxSignal(signal: NodeJS.Signals) {
  const signals: Partial<Record<NodeJS.Signals, number>> = {
    SIGHUP: 1,
    SIGINT: 2,
    SIGQUIT: 3,
    SIGKILL: 9,
    SIGUSR1: 10,
    SIGUSR2: 12,
    SIGPIPE: 13,
    SIGALRM: 14,
    SIGTERM: 15,
    SIGCONT: 18,
    SIGSTOP: 19,
    SIGTSTP: 20,
    SIGWINCH: 28,
  };
  const number = signals[signal];
  if (!number) {
    throw new Error(`Unsupported guest signal: ${signal}`);
  }
  return number;
}

export function routeSignals(
  session: TerminalSessionOptions,
  send: (signal: NodeJS.Signals) => Promise<void>,
  fail: (error: unknown) => void,
) {
  const processes = getProcessManager();
  const terminal = getTerminal();
  let active = true;
  const abort = () => {
    if (active) {
      void send("SIGKILL").catch(fail);
    }
  };
  processes.forcedTermination.addEventListener("abort", abort);
  terminal.signal.addEventListener("abort", abort);
  void processes.termination
    .then(async (signal) => {
      if (active && !(await session.forwardSignal?.(signal)) && active) {
        await send(signal);
      }
    })
    .catch(fail);
  return {
    [Symbol.dispose]() {
      active = false;
      processes.forcedTermination.removeEventListener("abort", abort);
      terminal.signal.removeEventListener("abort", abort);
    },
  };
}

export async function attach(
  vm: Sandbox,
  spec: SandboxExecSpec,
  session: TerminalSessionOptions,
) {
  const terminal = getTerminal();
  terminal.signal.throwIfAborted();
  // The SDK reports 255 for a killed process. Tini returns the shell's 128 + signal status.
  const { cmd, configure } = command({
    ...spec,
    command: ["/usr/bin/tini", "-s", "--", ...spec.command],
  });
  await using handle = await vm.execStreamWith(cmd, (b) => {
    const options = configure(b).tty(session.allocateTerminal);
    return session.attachStdin ? options.stdinPipe() : options.stdinNull();
  });
  const input = session.attachStdin ? await handle.takeStdin() : null;
  if (session.attachStdin && !input) {
    throw new Error("Microsandbox did not open session input.");
  }
  const source = terminal.input;
  await using sinks = new AsyncDisposableStack();
  if (input) {
    sinks.defer(() => closeInput(input));
  }
  using cleanup = new DisposableStack();
  const { promise: failure, reject } = Promise.withResolvers<never>();
  cleanup.use(
    routeSignals(session, (s) => handle.signal(linuxSignal(s)), reject),
  );
  let pending = Promise.resolve();
  if (session.allocateTerminal) {
    const resize = () => {
      pending = pending
        .then(() => handle.resize(terminal.rows, terminal.columns))
        .catch(reject);
    };
    terminal.stdout.on("resize", resize);
    cleanup.defer(() => terminal.stdout.off("resize", resize));
    resize();
    if (source.isTTY && input) {
      const raw = "isRaw" in source && source.isRaw === true;
      source.setRawMode?.(true);
      cleanup.defer(() => source.setRawMode?.(raw));
    }
  }
  if (input) {
    let reading = true;
    const data = (chunk: Uint8Array | string) => {
      source.pause();
      pending = pending
        .then(() => input.write(chunk))
        .then(() => {
          if (reading) {
            source.resume();
          }
        })
        .catch(reject);
    };
    const end = () => {
      pending = pending.then(() => input.close()).catch(reject);
    };
    const paused = source.isPaused();
    source.on("data", data).once("end", end).once("error", reject);
    source.resume();
    cleanup.defer(() => {
      reading = false;
      source.off("data", data).off("end", end).off("error", reject);
      if (paused || !source.listenerCount("data")) {
        source.pause();
      }
    });
  }
  try {
    const result = await Promise.race([
      consume(handle, terminal.stdout, terminal.stderr),
      failure,
    ]);
    return { ...result, stdout: "", stderr: "" };
  } finally {
    cleanup.dispose();
    await pending;
  }
}

export function logCommand(
  tail: number | undefined,
  follow: boolean,
): SandboxExecSpec {
  if (tail !== undefined && (!Number.isSafeInteger(tail) || tail < 0)) {
    throw new Error("Invalid Microsandbox log tail.");
  }
  return {
    command: [
      "/usr/bin/tail",
      // The session control checks startup failures every 50 ms. Read the log before it exits.
      ...(follow ? ["-f", "--sleep-interval=0.02"] : []),
      "-n",
      tail === undefined ? "+1" : String(tail),
      logFile,
    ],
    user: "root",
  };
}

export function follow(
  guest: Promise<Sandbox>,
  request: SandboxLogFollowRequest,
): SandboxLogSubscription {
  let stopped = false;
  let current: ExecHandle | undefined;
  const completion = (async () => {
    const vm = await guest;
    const { cmd, configure } = command(logCommand(request.tail, true));
    await using handle = await vm.execStreamWith(cmd, (b) =>
      configure(b).stdinNull(),
    );
    current = handle;
    if (stopped) return { exitCode: 0, stdout: "", stderr: "" };
    for await (const event of handle) {
      if (stopped) break;
      switch (event.kind) {
        case "stdout":
          request.onOutput(Buffer.from(event.data));
          break;
        case "stderr":
          request.onError(Buffer.from(event.data));
          break;
        case "exited":
          return { exitCode: event.code, stdout: "", stderr: "" };
      }
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  })().finally(() => {
    current = undefined;
  });
  void completion.catch(() => undefined);
  async function stop() {
    if (!stopped) {
      stopped = true;
      await current?.signal(9);
    }
    await completion;
  }
  return { completion, stop, [Symbol.asyncDispose]: stop };
}
