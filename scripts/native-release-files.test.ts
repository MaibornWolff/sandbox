import "core-js/stable/async-disposable-stack/index.js";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  archiveName,
  collectNativeCandidates,
  nativeTargets,
  sha256,
  writeLocalFormula,
} from "./native-release-files.js";

async function candidateSet(notarized = true) {
  const root = await mkdtemp(
    path.join(tmpdir(), "sandbox-native-assets-test-"),
  );
  const directory = path.join(root, "input");
  const releaseDirectory = path.join(root, "output");
  const version = "0.76.0";
  const entries = await Promise.all(
    nativeTargets.map(async (target) => {
      const artifact = path.join(directory, `sandbox-native-${target.id}`);
      const name = archiveName(target, version);
      const archive = path.join(artifact, name);
      await mkdir(artifact, { recursive: true });
      await writeFile(archive, target.id);
      const digest = await sha256(archive);
      await writeFile(
        path.join(artifact, "manifest.json"),
        JSON.stringify({
          target: target.id,
          version,
          sha256: digest,
          notarized: notarized && target.platform === "darwin",
        }),
      );
      return { target: target.id, archive, name, digest };
    }),
  );
  return {
    options: {
      directory,
      releaseDirectory,
      version,
      requireNotarization: true,
    },
    entries,
    async [Symbol.asyncDispose]() {
      await rm(root, { force: true, recursive: true });
    },
  };
}

test("collects verified archives and links each Mac archive to its own checksum", async () => {
  await using fixture = await candidateSet();
  await collectNativeCandidates(fixture.options);
  const output = fixture.options.releaseDirectory;
  const checksums = await readFile(
    path.join(output, "assets/SHA256SUMS"),
    "utf8",
  );
  const formula = await readFile(path.join(output, "sandbox.rb"), "utf8");
  for (const { target, name, digest } of fixture.entries) {
    expect(await readFile(path.join(output, "assets", name), "utf8")).toBe(
      target,
    );
    expect(checksums).toContain(`${digest}  ${name}\n`);
    if (target.startsWith("darwin-")) {
      expect(formula).toContain(
        `/releases/download/v${fixture.options.version}/${name}"\n    sha256 "${digest}"`,
      );
    }
  }
});

test("rejects an archive that differs from the tested candidate", async () => {
  await using fixture = await candidateSet();
  const archive = fixture.entries.find(({ target }) => target === "linux-x64");
  if (!archive) throw new Error("Missing Linux fixture");
  await writeFile(archive.archive, "changed");
  await expect(collectNativeCandidates(fixture.options)).rejects.toThrow(
    `SHA-256 mismatch for ${archive.name}`,
  );
});

test("generates a local Homebrew formula only from a verified archive", async () => {
  await using fixture = await candidateSet(false);
  const input = fixture.entries.find(({ target }) => target === "darwin-arm64");
  if (!input) throw new Error("Missing macOS fixture");
  const directory = path.dirname(input.archive);
  const formulaPath = path.join(directory, "sandbox.rb");
  await writeLocalFormula(directory, formulaPath);
  const formula = await readFile(formulaPath, "utf8");
  expect(formula).toContain(`url "file://`);
  expect(formula).toContain(`${input.name}"\n    sha256 "${input.digest}"`);
  expect(formula).not.toContain("on_intel do");

  await writeFile(input.archive, "changed");
  await expect(writeLocalFormula(directory, formulaPath)).rejects.toThrow(
    "SHA-256 mismatch",
  );
});

test("allows unsigned macOS archives for a dry run but not for publication", async () => {
  await using fixture = await candidateSet(false);
  await expect(collectNativeCandidates(fixture.options)).rejects.toThrow(
    "was not notarized",
  );
  await collectNativeCandidates({
    ...fixture.options,
    requireNotarization: false,
  });
  expect(
    await readFile(
      path.join(fixture.options.releaseDirectory, "sandbox.rb"),
      "utf8",
    ),
  ).toContain("on_arm do");
});
