import type { Command } from "commander";
import { buildCommand, buildReport } from "#modules/sandbox-images/index.js";
import type { JsonRegistry } from "../../json.js";
import { mergeCliOptions } from "../cli-options.js";
import { schema } from "./schema.js";

export function registerBuildCommand(program: Command, json: JsonRegistry) {
  const command = program
    .command("build")
    .description("Build/rebuild all layers")
    .option("--no-cache", "Rebuild without cache")
    .option("--user", "Build user and project layers (skip base)")
    .option("--project", "Build only project layer (skip base and user)");

  json.report(command, schema, {
    project: true,
    text: () => buildCommand(mergeCliOptions(program.opts(), command.opts())),
    json: () => buildReport(command.optsWithGlobals(), false),
  });
}
