import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import chalk from "chalk";
import { z } from "zod";

function run(command: string, ...args: string[]): void {
  console.error(`Running ${chalk.cyan(command)}`);
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} failed with exit code ${result.status ?? 1}`);
  }
}

function notarize(
  archive: string,
  key: string,
  keyId: string,
  issuer: string,
): void {
  const credentials = ["--key", key, "--key-id", keyId, "--issuer", issuer];
  const result = spawnSync(
    "xcrun",
    [
      "notarytool",
      "submit",
      archive,
      ...credentials,
      "--wait",
      "--output-format",
      "json",
    ],
    { encoding: "utf8" },
  );
  if (result.error) throw result.error;
  if (!result.stdout)
    throw new Error(`Notarization did not return a result: ${result.stderr}`);
  const receipt = z
    .object({ id: z.string(), status: z.string() })
    .parse(JSON.parse(result.stdout));
  console.error(`Notarization ${receipt.id}: ${receipt.status}`);
  if (result.status !== 0 || receipt.status !== "Accepted") {
    run("xcrun", "notarytool", "log", receipt.id, ...credentials);
    throw new Error(
      `Apple did not accept ${path.basename(archive)} for notarization`,
    );
  }
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing macOS signing setting ${name}`);
  return value;
}

export async function signMacosRelease(options: {
  readonly binary: string;
  readonly clipboard: string;
  readonly temp: string;
  readonly createArchive: () => void;
  readonly archive: string;
}): Promise<void> {
  const { binary, clipboard, temp, archive, createArchive } = options;
  const identity = required("MACOS_SIGNING_IDENTITY");
  const certificatePassword = required("MACOS_CERTIFICATE_PASSWORD");
  const keyId = required("MACOS_NOTARY_KEY_ID");
  const issuer = required("MACOS_NOTARY_ISSUER");
  const certificate = path.join(temp, "certificate.p12");
  const notaryKey = path.join(temp, "notary-key.p8");
  const entitlements = path.join(temp, "entitlements.plist");
  const keychain = path.join(temp, "sandbox-signing.keychain-db");
  const password = randomBytes(32).toString("hex");
  await Promise.all([
    writeFile(
      certificate,
      Buffer.from(required("MACOS_CERTIFICATE_BASE64"), "base64"),
      { mode: 0o600 },
    ),
    writeFile(
      notaryKey,
      Buffer.from(required("MACOS_NOTARY_KEY_BASE64"), "base64"),
      { mode: 0o600 },
    ),
    writeFile(
      entitlements,
      '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>\n',
    ),
  ]);
  run("security", "create-keychain", "-p", password, keychain);
  try {
    run("security", "unlock-keychain", "-p", password, keychain);
    run(
      "security",
      "import",
      certificate,
      "-k",
      keychain,
      "-P",
      certificatePassword,
      "-T",
      "/usr/bin/codesign",
    );
    run(
      "security",
      "set-key-partition-list",
      "-S",
      "apple-tool:,apple:,codesign:",
      "-s",
      "-k",
      password,
      keychain,
    );
    const sign = [
      "--force",
      "--options",
      "runtime",
      "--timestamp",
      "--keychain",
      keychain,
      "--sign",
      identity,
    ];
    run("codesign", ...sign, clipboard);
    run("codesign", ...sign, "--entitlements", entitlements, binary);
    run("codesign", "--verify", "--strict", clipboard, binary);
    createArchive();
    notarize(archive, notaryKey, keyId, issuer);
  } finally {
    run("security", "delete-keychain", keychain);
  }
}
