import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { checks, classify, type Group, type Step } from "./check.config.js";

function command(...cmd: string[]) {
  const result = Bun.spawnSync(cmd);
  if (result.exitCode !== 0)
    throw new Error(`${cmd.join(" ")} failed: ${result.stderr}`);
  return result.stdout.toString();
}

export function cacheRoot() {
  return path.join(
    command(
      "git",
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ).trimEnd(),
    "check-cache",
    "v1",
  );
}

function digest(data: string | Buffer) {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

async function fingerprint(file: string) {
  try {
    const stat = await lstat(file);
    if (stat.isSymbolicLink()) return `link:${await readlink(file)}`;
    if (!stat.isFile()) throw new Error(`Not a regular file: ${file}`);
    return `${stat.mode & 0o111}:${digest(await readFile(file))}`;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return "missing";
    throw error;
  }
}

async function manifest(paths: string[]) {
  const hashes: string[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: 16 }, async () => {
      while (next < paths.length) {
        const i = next++;
        const file = paths[i];
        if (file !== undefined) hashes[i] = await fingerprint(file);
      }
    }),
  );
  return paths.map((file, i) => [file, hashes[i]] as const);
}

export async function buildOutput() {
  const files = Array.from(
    new Bun.Glob("dist/**").scanSync({ dot: true, onlyFiles: true }),
  ).sort();
  return files.length
    ? digest(JSON.stringify(await manifest(files)))
    : undefined;
}

interface Inputs {
  key: string;
  files: Record<string, string | undefined>;
}

export function checkFiles() {
  return Array.from(
    new Set(
      command("git", "ls-files", "-coz", "--exclude-standard")
        .split("\0")
        .filter(Boolean),
    ),
  ).sort();
}

export async function snapshot() {
  const files = checkFiles();
  const groups = new Map(files.map((file) => [file, classify(file)]));
  const unknown = files.filter((file) => !groups.get(file)?.length);
  if (unknown.length)
    throw new Error(
      `Unclassified check inputs:\n  ${unknown.join("\n  ")}\nAdd a glob in scripts/check.config.ts and assign its group to every check that reads these files.`,
    );
  const entries = await manifest(files);
  const tools = [
    Bun.version,
    command("node", "--version").trim(),
    process.platform,
    process.arch,
    process.env.SANDBOX,
  ];
  return (step: Step) => {
    const inputs: readonly Group[] = checks[step];
    const relevant = entries.filter(([file]) =>
      groups
        .get(file)
        ?.some((group) => group === "global" || inputs.includes(group)),
    );
    return {
      key: digest(
        JSON.stringify([
          step,
          tools,
          step === "build" ? process.cwd() : null,
          relevant,
        ]),
      ),
      files: Object.fromEntries(relevant),
    };
  };
}

export async function atomicWrite(file: string, data: string) {
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true });
  const temp = path.join(dir, randomUUID());
  try {
    await writeFile(temp, data);
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

export function resultCache(root: string, step: Step, inputs: Inputs) {
  const dir = path.join(root, step.replace(":", "-"));
  const marker = path.join(dir, inputs.key);
  const latest = path.join(dir, "latest.json");
  return {
    async reason() {
      const value = await readFile(marker, "utf8").catch(() => undefined);
      if (value === inputs.key && step !== "build") return;
      if (step === "build" && value?.startsWith(`${inputs.key}:`)) {
        const output = await buildOutput();
        if (output && value === `${inputs.key}:${output}`) return;
        return "missing or changed dist output";
      }
      return "no matching result";
    },
    async changes() {
      try {
        const previous = JSON.parse(await readFile(latest, "utf8"));
        return [
          ...new Set([...Object.keys(previous), ...Object.keys(inputs.files)]),
        ].filter((file) => previous[file] !== inputs.files[file]);
      } catch {
        return [];
      }
    },
    async forget() {
      await rm(marker, { force: true });
    },
    async save(output?: string) {
      if (step === "build" && !output) return;
      await atomicWrite(
        marker,
        output ? `${inputs.key}:${output}` : inputs.key,
      );
      await atomicWrite(latest, JSON.stringify(inputs.files));
      const names = (await readdir(dir)).filter(
        (name) => /^[a-f0-9]{64}$/.test(name) && name !== inputs.key,
      );
      if (names.length >= 32) {
        const ages = await Promise.all(
          names.map(async (name) => ({
            name,
            time: (await lstat(path.join(dir, name))).mtimeMs,
          })),
        );
        for (const { name } of ages.sort((a, b) => b.time - a.time).slice(31))
          await rm(path.join(dir, name), { force: true });
      }
    },
  };
}
