import type { Command } from "commander";
import { buildReport, upgradeCommand } from "#modules/sandbox-images/index.js";
import type { JsonRegistry } from "../../json.js";
import { schema } from "../build/schema.js";
import { mergeCliOptions } from "../cli-options.js";

export function registerUpgradeCommand(program: Command, json: JsonRegistry) {
  const command = program
    .command("upgrade")
    .description("Rebuild all layers with --no-cache (fresh packages)")
    .option("--user", "Rebuild user and project layers (skip base)")
    .option("--project", "Rebuild only project layer (skip base and user)");

  json.report(command, schema, {
    project: true,
    text: () => upgradeCommand(mergeCliOptions(program.opts(), command.opts())),
    json: () => buildReport(command.optsWithGlobals(), true),
  });
}
