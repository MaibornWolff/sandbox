function isSafeRelativePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !value.includes("\\") &&
    value
      .replace(/\/$/, "")
      .split("/")
      .every((segment) => segment !== "" && segment !== "." && segment !== "..")
  );
}

export function parseSettingsManifest(serialized: string | undefined): {
  readonly copyPaths: readonly string[];
} {
  if (!serialized) return { copyPaths: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    throw new Error("Invalid SANDBOX_SETTINGS: expected valid JSON");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Object.keys(parsed).length !== 1 ||
    !("copyPaths" in parsed) ||
    !Array.isArray(parsed.copyPaths) ||
    !parsed.copyPaths.every(isSafeRelativePath)
  ) {
    throw new Error(
      "Invalid SANDBOX_SETTINGS: expected copyPaths with safe relative paths",
    );
  }
  return { copyPaths: parsed.copyPaths };
}
