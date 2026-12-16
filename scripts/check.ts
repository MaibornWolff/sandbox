import { checks, type Step, selectedChecks, stages } from "./check.config.js";
import {
  buildOutput,
  cacheRoot,
  resultCache,
  snapshot,
} from "./check-cache.js";
import { batches, execute } from "./check-execution.js";

function elapsed(start: number) {
  return `${((performance.now() - start) / 1000).toFixed(2)}s`;
}

export async function runBatch(
  batch: Step[],
  run: (step: Step, signal: AbortSignal) => Promise<number>,
) {
  const controller = new AbortController();
  let failure = 0;
  await Promise.all(
    batch.map(async (step) => {
      let code = 1;
      try {
        code = await run(step, controller.signal);
      } catch (error) {
        console.error(`${step}: ${error}`);
      }
      if (code && !failure) {
        failure = code;
        controller.abort();
      }
    }),
  );
  return failure;
}

async function validateConfiguration() {
  const pkg = await Bun.file("package.json").json();
  for (const name of Object.keys(checks)) {
    if (!pkg.scripts[name] || !stages.flat().some((step) => step === name))
      throw new Error(`Missing script or stage for ${name}`);
  }
}

async function main(args: string[]) {
  const start = performance.now();
  const verbose = args.includes("--verbose");
  const dry = args.includes("--dry-run");
  const force = args.includes("--force") || process.env.CI === "true";
  const selected = selectedChecks(
    args.filter((arg) => !["--force", "--verbose", "--dry-run"].includes(arg)),
  );
  await validateConfiguration();
  const root = cacheRoot();
  let inputs = await snapshot();
  const passed = new Map<Step, string>();
  let output: string | undefined;
  const cached = new Set<Step>();
  async function needsRun(step: Step) {
    const cache = resultCache(root, step, inputs(step));
    const reason = force ? "forced" : await cache.reason();
    if (!reason) {
      cached.add(step);
      console.log(`✓ ${step} cached`);
      return false;
    }
    if (verbose || dry) {
      const changes = await cache.changes();
      console.log(
        `▶ ${step}: ${reason}${changes.length ? ` (since last execution: ${changes.join(", ")})` : ""}`,
      );
    }
    return !dry;
  }
  async function run(step: Step, batch: Step[], signal: AbortSignal) {
    const before = performance.now();
    const initial = inputs(step);
    await resultCache(root, step, initial)
      .forget()
      .catch((error) => console.warn(`Cannot clear ${step} result: ${error}`));
    const code = await execute(step, batch, root, signal, verbose);
    if (signal.aborted) return 1;
    console.log(`${code ? "✗" : "✓"} ${step} ${elapsed(before)}`);
    if (!code) {
      if (step === "build") output = await buildOutput();
      passed.set(step, initial.key);
    }
    return code;
  }
  async function stage(steps: Step[]) {
    const pending: Step[] = [];
    for (const step of steps)
      if (selected.has(step) && (await needsRun(step))) pending.push(step);
    for (const batch of batches(pending)) {
      const code = await runBatch(batch, (step, signal) =>
        run(step, batch, signal),
      );
      if (code) return code;
    }
    return 0;
  }
  async function afterLint() {
    const previous = inputs;
    inputs = await snapshot();
    if (
      !selected.has("typecheck") ||
      previous("typecheck").key === inputs("typecheck").key
    )
      return 0;
    cached.delete("typecheck");
    passed.delete("typecheck");
    return stage(["typecheck"]);
  }
  for (const steps of stages) {
    const code = await stage(steps);
    if (code) return finish(code);
    if (steps.includes("lint") && passed.has("lint")) {
      const retry = await afterLint();
      if (retry) return finish(retry);
    }
  }
  if (dry) return 0;
  return finish(0);

  async function finish(code: number) {
    const after = passed.size ? await snapshot() : inputs;
    for (const [step, key] of passed) {
      if (after(step).key !== key) {
        console.log(`${step}: inputs changed, not cached`);
        continue;
      }
      await resultCache(root, step, after(step))
        .save(step === "build" ? output : undefined)
        .catch((error) => console.warn(`Cannot cache ${step}: ${error}`));
    }
    if (
      !code &&
      [...selected].some((step) => after(step).key !== inputs(step).key)
    )
      throw new Error("Inputs changed during checks. Run bun check again.");
    console.log(
      `${code ? "Checks failed" : "Checks passed"} in ${elapsed(start)} (${cached.size} cached, ${passed.size} passed)`,
    );
    return code;
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
