import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import type { Step } from "./check.config.js";
import { atomicWrite } from "./check-cache.js";

export function batches(steps: Step[], cpus = availableParallelism()) {
  const size = Math.max(1, Math.floor(cpus / 2));
  const result: Step[][] = [];
  for (let i = 0; i < steps.length; i += size)
    result.push(steps.slice(i, i + size));
  return result;
}

function workers(step: Step, batch: Step[]) {
  const budget = Math.max(
    1,
    availableParallelism() -
      batch.filter((name) => !name.startsWith("test")).length -
      1,
  );
  if (!batch.includes("test") || !batch.includes("test:scripts")) return budget;
  const scripts = Math.max(1, Math.floor(budget / 3));
  return step === "test" ? Math.max(1, budget - scripts) : scripts;
}

export async function localRuntime(
  cleanup: AsyncDisposableStack,
  source: string,
) {
  try {
    const root = await mkdtemp(path.join(tmpdir(), "sandbox-check-"));
    cleanup.defer(() => rm(root, { recursive: true, force: true }));
    const directory = path.join(root, "runtime");
    await cp(source, directory, { recursive: true });
    return directory;
  } catch (error) {
    console.warn(`Could not copy the test runtime. Using ${source}: ${error}`);
    return undefined;
  }
}

async function timingFile(
  root: string,
  step: Step,
  cleanup: AsyncDisposableStack,
) {
  const base = path.join(root, "timings", step.replace(":", "-"));
  const file = `${base}-${randomUUID()}.json`;
  try {
    const previous = await readFile(`${base}.json`, "utf8").catch(
      () => '{"version":1,"files":{}}',
    );
    const data = JSON.parse(previous);
    if (
      data.version !== 1 ||
      !data.files ||
      !Object.values(data.files).every((value) => typeof value === "number")
    )
      throw new Error("Invalid timings");
    await atomicWrite(file, previous);
    cleanup.defer(() => rm(file, { force: true }));
    return {
      file,
      save: async () =>
        atomicWrite(`${base}.json`, await readFile(file, "utf8")),
    };
  } catch (error) {
    console.warn(`Cannot use ${step} timings: ${error}`);
    return undefined;
  }
}

function stopChild(child: Bun.Subprocess) {
  if (process.platform === "win32") {
    Bun.spawnSync(["taskkill", "/pid", String(child.pid), "/t", "/f"]);
    return;
  }
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill();
  }
}

async function environment(
  step: Step,
  cleanup: AsyncDisposableStack,
  verbose: boolean,
) {
  const env = { ...process.env };
  delete env.SANDBOX_TEST_RUNTIME;
  delete env.SANDBOX_BUILD_DIR;
  if (step === "test" && env.SANDBOX === "1") {
    const copy = await localRuntime(cleanup, "dist/runtime");
    if (copy) env.SANDBOX_TEST_RUNTIME = copy;
    if (verbose) console.log(`Runtime: ${copy ?? "dist/runtime"}`);
  }
  return env;
}

export async function execute(
  step: Step,
  batch: Step[],
  root: string,
  signal: AbortSignal,
  verbose: boolean,
) {
  await using cleanup = new AsyncDisposableStack();
  const cmd = [process.execPath, "run", step];
  const env = await environment(step, cleanup, verbose);
  const timings = step.startsWith("test")
    ? await timingFile(root, step, cleanup)
    : undefined;
  if (step.startsWith("test")) cmd.push(`--parallel=${workers(step, batch)}`);
  if (timings) cmd.push(`--timings=${timings.file}`, "--update-timings");
  if (signal.aborted) return 1;
  if (verbose) console.log(cmd.join(" "));
  const child = Bun.spawn(cmd, {
    stdout: "pipe",
    stderr: "pipe",
    env,
    detached: process.platform !== "win32",
  });
  const stop = () => stopChild(child);
  signal.addEventListener("abort", stop, { once: true });
  cleanup.defer(() => signal.removeEventListener("abort", stop));
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (verbose || (code !== 0 && !signal.aborted))
    console.log(`--- ${step} ---\n${out}${err}`.trimEnd());
  if (!code && timings)
    await timings
      .save()
      .catch((error) => console.warn(`Cannot save timings: ${error}`));
  return code;
}
