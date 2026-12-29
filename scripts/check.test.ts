import { expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { cleanupTestDir, createTestDir } from "#test/utils.js";
import { checks, selectedChecks } from "./check.config.js";
import { runBatch } from "./check.js";
import { batches, localRuntime } from "./check-execution.js";

function fixture() {
  const root = createTestDir("checks");
  const file = (name: string) => path.join(root, name);
  const write = (name: string, data: string) => writeFileSync(file(name), data);
  mkdirSync(file("scripts"));
  mkdirSync(file("src"));
  for (const name of [
    "check.ts",
    "check-cache.ts",
    "check.config.ts",
    "check-execution.ts",
  ])
    copyFileSync(new URL(name, import.meta.url), file(`scripts/${name}`));
  const env = {
    PATH: process.env.PATH,
    CI: "false",
    SYSTEMROOT: process.env.SYSTEMROOT,
  };
  const git = Bun.spawnSync(["git", "init", "-q"], { cwd: root, env });
  expect(git.exitCode).toBe(0);
  const scripts = Object.fromEntries(
    Object.keys(checks).map((name) => [name, `bun scripts/fake.ts ${name}`]),
  );
  write("package.json", JSON.stringify({ scripts }));
  write(".gitignore", "dist/\n");
  write(
    "scripts/fake.ts",
    `import {writeFileSync,mkdirSync} from 'node:fs';
 const name=process.argv[2];console.log('started '+name);
 if(name==='build'){mkdirSync('dist',{recursive:true});writeFileSync('dist/result','built')}
 if(name==='lint' && process.env.FIX)writeFileSync('src/a.ts','fixed');
 if(name==='typecheck' && process.env.EDIT)writeFileSync('src/a.ts','concurrent change');
 if(name===process.env.FAIL)process.exit(7);`,
  );
  write("src/a.ts", "original");
  function run(args: string[], extra: Record<string, string> = {}) {
    const p = Bun.spawnSync(
      [process.execPath, "scripts/check.ts", "--verbose", ...args],
      { cwd: root, env: { ...env, ...extra } },
    );
    return {
      code: p.exitCode,
      text: p.stdout.toString() + p.stderr.toString(),
    };
  }
  return { run, file, write, [Symbol.dispose]: () => cleanupTestDir(root) };
}

test("rejects unknown inputs before even a forced filtered check", () => {
  using repo = fixture();
  repo.write("unknown.txt", "new");
  const result = repo.run(["lint", "--force"]);
  expect(result.code).toBe(1);
  expect(result.text).toContain("unknown.txt");
  expect(result.text).not.toContain("started lint");
});

test("hashes untracked files and reuses older results after a revert", () => {
  using repo = fixture();
  expect(repo.run(["typecheck", "--dry-run"]).text).not.toContain(
    "started typecheck",
  );
  expect(repo.run(["typecheck"]).text).toContain("started typecheck");
  repo.write("CHANGELOG.md", "new");
  expect(repo.run(["typecheck"]).text).toContain("typecheck cached");
  repo.write("src/b.ts", "change");
  expect(repo.run(["typecheck"]).text).toContain("started typecheck");
  rmSync(repo.file("src/b.ts"));
  expect(repo.run(["typecheck"]).text).toContain("typecheck cached");
  repo.write("bun.lock", "change");
  expect(repo.run(["typecheck"]).text).toContain("started typecheck");
});

test("validates local build outputs and reruns typecheck after lint fixes", () => {
  using repo = fixture();
  const result = repo.run(["typecheck", "lint", "build"], { FIX: "1" });
  expect(result.text.match(/started typecheck/g)).toHaveLength(2);
  expect(repo.run(["build"]).text).toContain("build cached");
  repo.write("dist/result", "other");
  expect(repo.run(["build"]).text).toContain("started build");
  expect(readFileSync(repo.file("dist/result"), "utf8")).toBe("built");
});

test("stops at the failing gate and only caches successful steps", () => {
  using repo = fixture();
  const result = repo.run([], { FAIL: "lint" });
  expect(result.code).toBe(7);
  expect(result.text).not.toContain("started build");
  const retry = repo.run(["typecheck", "lint"]);
  expect(retry.text).toContain("typecheck cached");
  expect(retry.text).toContain("started lint");
});

test("does not trust a forced failure or an edit during a check", () => {
  using repo = fixture();
  expect(repo.run(["typecheck"]).code).toBe(0);
  expect(repo.run(["typecheck", "--force"], { FAIL: "typecheck" }).code).toBe(
    7,
  );
  const changed = repo.run(["typecheck"], { EDIT: "1" });
  expect(changed.code).toBe(1);
  expect(changed.text).toContain("inputs changed, not cached");
  expect(repo.run(["typecheck"]).text).toContain("started typecheck");
  repo.write("src/a.ts", "original");
  expect(repo.run(["typecheck"]).text).toContain("started typecheck");
});

test("a source test edit does not rebuild or rerun script tests", () => {
  using repo = fixture();
  expect(repo.run(["tests"]).code).toBe(0);
  repo.write("src/a.test.ts", "new test");
  const preview = repo.run(["tests", "--dry-run"]);
  expect(preview.text).toContain("build cached");
  expect(preview.text).toContain("test:scripts cached");
  expect(preview.text).toContain("test: no matching result");
});

test("aborts and awaits siblings while preserving the original failure", async () => {
  let settled = false;
  const code = await runBatch(
    ["architecture", "deprecations"],
    async (step, signal) => {
      if (step === "deprecations") return 2;
      await new Promise((resolve) => signal.addEventListener("abort", resolve));
      settled = true;
      return 1;
    },
  );
  expect(settled).toBe(true);
  expect(code).toBe(2);
});

test("includes build prerequisites and limits batches on small machines", () => {
  expect(selectedChecks(["tests"])).toEqual(
    new Set(["build", "test", "test:scripts"]),
  );
  expect(() => selectedChecks(["typo"])).toThrow("Unknown check");
  expect(batches(["test", "test:scripts"], 2)).toEqual([
    ["test"],
    ["test:scripts"],
  ]);
});

test("falls back to the original runtime when staging fails", async () => {
  await using cleanup = new AsyncDisposableStack();
  using repo = fixture();
  expect(await localRuntime(cleanup, repo.file("missing"))).toBeUndefined();
});
