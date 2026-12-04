import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

export const nativeTargets = [
  {
    id: "darwin-arm64",
    runner: "macos-15",
    platform: "darwin",
    arch: "arm64",
    clipboard: "darwin-arm64",
    extension: "zip",
  },
  {
    id: "darwin-x64",
    runner: "macos-15-intel",
    platform: "darwin",
    arch: "x64",
    clipboard: "darwin-x64",
    extension: "zip",
  },
  {
    id: "linux-arm64",
    runner: "ubuntu-24.04-arm",
    platform: "linux",
    arch: "arm64",
    extension: "tar.gz",
  },
  {
    id: "linux-x64",
    runner: "ubuntu-24.04",
    platform: "linux",
    arch: "x64",
    clipboard: "linux-x64-gnu",
    extension: "tar.gz",
  },
  {
    id: "windows-x64",
    runner: "windows-2025",
    platform: "win32",
    arch: "x64",
    clipboard: "win32-x64-msvc",
    extension: "zip",
  },
] as const;

export type NativeTarget = (typeof nativeTargets)[number];
export const versionSchema = z.string().regex(/^0\.\d+\.\d+$/);
const digestSchema = z.string().regex(/^[0-9a-f]{64}$/);
const candidateSchema = z.object({
  target: z.string(),
  version: versionSchema,
  sha256: digestSchema,
  notarized: z.boolean(),
});
export type NativeCandidate = z.infer<typeof candidateSchema>;

export function archiveName(target: NativeTarget, version: string): string {
  return `sandbox-${version}-${target.id}.${target.extension}`;
}

export async function sha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function readVerifiedArchive(directory: string) {
  const manifest = candidateSchema.parse(
    JSON.parse(await readFile(path.join(directory, "manifest.json"), "utf8")),
  );
  const target = nativeTargets.find(({ id }) => id === manifest.target);
  if (!target) throw new Error(`Unknown native target: ${manifest.target}`);
  const name = archiveName(target, manifest.version);
  const file = path.join(directory, name);
  if ((await sha256(file)) !== manifest.sha256)
    throw new Error(`SHA-256 mismatch for ${name}`);
  return { target, manifest, file, name };
}

type VerifiedArchive = Awaited<ReturnType<typeof readVerifiedArchive>>;

function renderFormula(
  version: string,
  archives: readonly VerifiedArchive[],
  baseUrl: URL,
): string {
  const declarations = archives
    .filter(({ target }) => target.platform === "darwin")
    .map(
      ({ target, name, manifest }) =>
        `  on_${target.arch === "arm64" ? "arm" : "intel"} do\n    url "${new URL(name, baseUrl).href}"\n    sha256 "${manifest.sha256}"\n  end`,
    );
  if (declarations.length === 0)
    throw new Error("Missing macOS archive for Homebrew");
  return `class Sandbox < Formula
  desc "Container sandbox CLI for coding agents"
  homepage "https://github.com/MaibornWolff/sandbox"
  version "${version}"
  license "BSD-3-Clause"
  depends_on :macos

${declarations.join("\n\n")}

  def install
    libexec.install Dir["*"]
    bin.install_symlink libexec/"bin/sandbox"
  end

  def caveats
    "Sandbox needs a running Docker, Podman, or Apple container engine."
  end

  test do
    assert_equal version.to_s, shell_output("#{bin}/sandbox --version").strip
    system bin/"sandbox", "init", "--project", "--tools", "python"
    assert_path_exists testpath/".sandbox/config.toml"
    assert_path_exists testpath/".sandbox/docker/Dockerfile"
  end
end
`;
}

export async function writeLocalFormula(
  directory: string,
  output: string,
): Promise<void> {
  const archive = await readVerifiedArchive(directory);
  const baseUrl = pathToFileURL(`${directory}${path.sep}`);
  await writeFile(
    output,
    renderFormula(archive.manifest.version, [archive], baseUrl),
  );
}

export async function collectNativeCandidates(options: {
  readonly directory: string;
  readonly releaseDirectory: string;
  readonly version: string;
  readonly requireNotarization: boolean;
}): Promise<void> {
  const { directory, releaseDirectory, version, requireNotarization } = options;
  const entries = await Promise.all(
    nativeTargets.map(async (target) => {
      const archive = await readVerifiedArchive(
        path.join(directory, `sandbox-native-${target.id}`),
      );
      const { manifest } = archive;
      if (archive.target !== target || manifest.version !== version) {
        throw new Error(
          `Native candidate does not match ${target.id} at version ${version}`,
        );
      }
      if (
        requireNotarization &&
        target.platform === "darwin" &&
        !manifest.notarized
      ) {
        throw new Error(
          `Candidate ${target.id} was not notarized. Run a signed dry run or enable sign_macos.`,
        );
      }
      return archive;
    }),
  );
  const assets = path.join(releaseDirectory, "assets");
  await mkdir(assets, { recursive: true });
  await Promise.all(
    entries.map(({ file, name }) => copyFile(file, path.join(assets, name))),
  );
  await writeFile(
    path.join(assets, "SHA256SUMS"),
    entries
      .map(({ name, manifest }) => `${manifest.sha256}  ${name}\n`)
      .join(""),
  );
  const baseUrl = new URL(
    `https://github.com/MaibornWolff/sandbox/releases/download/v${version}/`,
  );
  await writeFile(
    path.join(releaseDirectory, "sandbox.rb"),
    renderFormula(version, entries, baseUrl),
  );
}
