import type { PersistPathInput, SettingsEntryInput } from "./config.js";
import type { TomlConfig } from "./toml-config-schema.js";

interface ValidationResult {
  valid: boolean;
  warnings: string[];
  errors: string[];
  suggestRegenerate: boolean;
}

function validateNamedVolumePath(input: PersistPathInput): string | null {
  const p = input.path;
  if (input.default !== undefined) {
    return `use_named_volume cannot be combined with default. Path: "${p}"`;
  }
  if (input.only_if_exists) {
    return `use_named_volume cannot be combined with only_if_exists. Path: "${p}"`;
  }
  if (hasGlobChars(p)) {
    return `use_named_volume cannot be combined with glob paths. Path: "${p}"`;
  }
  if (!p.startsWith("/") && !p.startsWith("~/")) {
    return `use_named_volume requires an absolute or home-relative (~/...) container path. Path: "${p}"`;
  }
  return null;
}

export function validateDiskPath(p: string): string | null {
  const relative = p.slice(p.startsWith("/") ? 1 : 2);
  if (
    !(p.startsWith("/") || p.startsWith("~/") || p.startsWith("./")) ||
    p.replace(/\/$/u, "") === "/home/sandbox" ||
    /[:\p{Cc}]/u.test(p) ||
    !isNormalizedRelativePath(relative) ||
    (hasGlobChars(p) && /(?:^|[/{,])\.\.(?:$|[/},])/u.test(relative))
  ) {
    return `Invalid disk path ${JSON.stringify(p)}. Choose a directory below /, ~/ or ./, not the root, home or project directory. Avoid traversal, repeated separators, backslashes, colons and control characters.`;
  }
  return null;
}

function validatePathScope(global: boolean, p: string): string | null {
  if (!p.startsWith("/") && !p.startsWith("./") && !p.startsWith("~")) {
    return `Invalid path format: "${p}". Must start with "/" (absolute), "./" (project-relative), or "~/" (home-relative).`;
  }
  if (global && p.startsWith("./")) {
    return `Invalid global path: "${p}". Global paths cannot use project-relative format (./). Use ~/ or / instead.`;
  }
  if (global && hasGlobChars(p)) {
    return `Glob patterns cannot be used with global: true. Path: "${p}"`;
  }
  if (hasGlobChars(p) && !p.startsWith("./")) {
    return `Glob patterns are only supported for project-relative paths (./). Path: "${p}"`;
  }
  return null;
}

/**
 * Validate a persist_path format.
 * Valid formats:
 *   - ~/foo or ~  → Home-relative (expands to /home/sandbox/foo)
 *   - ./foo       → Project-relative (relative to workdir)
 *   - /foo        → Absolute container path
 * Invalid formats: bare paths without prefix (e.g., "node_modules")
 *
 * Additional validation:
 *   - global: true requires ~/ or / prefix (not ./)
 *   - Glob patterns cannot be used with global: true
 *   - Glob patterns only supported for project-relative paths (./)
 *   - use_named_volume requires an absolute or home-relative (~/...) path
 * @testonly
 */
export function validatePersistPath(input: PersistPathInput): string | null {
  const p = input.path;
  if (input.use_named_volume !== undefined) {
    if (input.storage !== undefined) {
      return `storage cannot be combined with use_named_volume. Path: ${JSON.stringify(p)}`;
    }
    return validateNamedVolumePath(input);
  }
  if (input.storage === "disk") {
    if (input.default !== undefined) {
      return `storage = "disk" cannot be combined with default. Path: ${JSON.stringify(p)}`;
    }
    const error = validateDiskPath(p);
    if (error) return error;
  }
  return validatePathScope(input.global ?? false, p);
}

/**
 * Check if a path uses glob patterns
 */
export function hasGlobChars(p: string): boolean {
  return /[*?[\]{}]/.test(p);
}

/**
 * Validate a settings pattern format.
 * Valid formats:
 *   - ~/foo or ~/.foo  → Home-relative pattern
 *   - !~/foo           → Exclusion pattern (home-relative)
 * Invalid formats: patterns without ~/ prefix
 * @testonly
 */
export function validateSettingsPattern(pattern: string): string | null {
  if (pattern.startsWith("!")) {
    const rest = pattern.slice(1);
    if (!rest.startsWith("~/")) {
      return `Invalid exclusion pattern: "${pattern}". Must start with "!~/" (e.g., "!~/node_modules").`;
    }
    return null;
  }

  if (!pattern.startsWith("~/")) {
    return `Invalid settings pattern: "${pattern}". Must start with "~/" (e.g., "~/.claude/skills/").`;
  }

  return null;
}

function isNormalizedRelativePath(relativePath: string): boolean {
  const segments = relativePath.split("/");
  return (
    relativePath.length > 0 &&
    !relativePath.includes("\\") &&
    segments.every(
      (segment, index) =>
        segment !== "." &&
        segment !== ".." &&
        (segment !== "" || index === segments.length - 1),
    )
  );
}

function validateSettingsEntry(input: SettingsEntryInput): string | null {
  const path = typeof input === "string" ? input : input.path;
  const mode = typeof input === "string" ? "mount" : (input.mode ?? "mount");
  const pathError = validateSettingsPattern(path);
  if (pathError) return pathError;
  const relative = path.slice(path.startsWith("!~/") ? 3 : 2);
  if (!isNormalizedRelativePath(relative)) {
    return `Invalid settings path: "${path}". Use a normalized home-relative path without '.', '..', repeated separators, or backslashes.`;
  }
  if (mode === "copy" && path.startsWith("!")) {
    return `Copy setting path must not be an exclusion: "${path}".`;
  }
  if (mode === "copy" && hasGlobChars(path)) {
    return `Copy setting path must be literal and cannot contain a glob: "${path}".`;
  }
  return null;
}

function validatePersistPaths(
  paths: PersistPathInput[],
  result: ValidationResult,
): void {
  const seenNamedVolumes = new Set<string>();
  for (const p of paths) {
    const error = validatePersistPath(p);
    const incompatibleStorage =
      p.storage !== undefined && p.use_named_volume !== undefined;
    if (error && (p.storage === "disk" || incompatibleStorage)) {
      result.errors.push(error);
      result.valid = false;
      continue;
    }
    if (error) {
      result.warnings.push(error);
      result.suggestRegenerate = true;
    }
    if (hasGlobChars(p.path) && p.only_if_exists === false) {
      result.warnings.push(
        `only_if_exists: false has no effect on glob patterns (globs only match existing paths): "${p.path}"`,
      );
    }
    if (p.use_named_volume === undefined) continue;
    if (seenNamedVolumes.has(p.use_named_volume)) {
      result.warnings.push(
        `Duplicate use_named_volume value: "${p.use_named_volume}"`,
      );
      result.suggestRegenerate = true;
    }
    seenNamedVolumes.add(p.use_named_volume);
  }
}

/**
 * Validate config and detect deprecated patterns
 */
export function validateConfig(config: TomlConfig): ValidationResult {
  const result: ValidationResult = {
    valid: true,
    warnings: [],
    errors: [],
    suggestRegenerate: false,
  };

  validatePersistPaths(config.persist_paths ?? [], result);

  for (const entry of config.settings ?? []) {
    const error = validateSettingsEntry(entry);
    if (error) {
      result.errors.push(error);
      result.valid = false;
      result.suggestRegenerate = true;
    }
  }

  return result;
}
