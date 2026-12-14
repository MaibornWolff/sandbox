import * as fs from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import { isFileNotFoundError } from "#shared/errors/index.js";

function privateDirectory(directory: string) {
  const info = fs.lstatSync(directory, { throwIfNoEntry: false });
  return (
    info?.isDirectory() &&
    info.uid === userInfo().uid &&
    (info.mode & 0o777) === 0o700
  );
}

export function socketOwner(directory: string): string | undefined {
  try {
    if (!privateDirectory(directory)) return;
    const files = fs
      .readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.name !== "bridge");
    const [marker] = files;
    return files.length === 1 && marker?.isFile() ? marker.name : undefined;
  } catch (error) {
    if (!isFileNotFoundError(error)) {
      throw error;
    }
    return;
  }
}

export function claimSocketDirectory(directory: string, marker: string) {
  try {
    fs.mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      return false;
    }
    throw error;
  }
  try {
    fs.writeFileSync(path.join(directory, marker), "", { flag: "wx" });
    return true;
  } catch (error) {
    fs.rmdirSync(directory);
    throw error;
  }
}

export function releaseSocketDirectory(directory: string, marker: string) {
  if (socketOwner(directory) !== marker) return;
  const socket = path.join(directory, "bridge");
  const info = fs.lstatSync(socket, { throwIfNoEntry: false });
  if (info && !info.isSocket()) return;
  // Only the process that removes this exact lease can reclaim a stale socket.
  try {
    fs.unlinkSync(path.join(directory, marker));
  } catch (error) {
    if (isFileNotFoundError(error)) return;
    throw error;
  }
  if (info) {
    fs.unlinkSync(socket);
  }
  fs.rmdirSync(directory);
}
