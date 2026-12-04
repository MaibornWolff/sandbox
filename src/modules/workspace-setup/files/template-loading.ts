import * as path from "node:path";
import { readTextFile } from "#platform/filesystem/index.js";
import { getTemplatesDirectory } from "../workspace-asset-paths.js";

export function loadTemplate(name: string): string {
  const templatesDir = getTemplatesDirectory();
  const templatePath = path.join(templatesDir, name);
  return readTextFile(templatePath);
}
