import type { Command } from "commander";
import {
  statusCommand,
  statusReport,
  statusSchema,
} from "#modules/sandbox-containers/index.js";
import type { JsonRegistry } from "../../json.js";

export function registerStatusCommand(program: Command, json: JsonRegistry) {
  const command = program
    .command("status")
    .description("Show sandbox container status")
    .option(
      "-a, --all",
      "Show the containers of all projects (not just current project)",
    )
    .option(
      "--session <id>",
      "Show only the session with this ID or unique ID prefix (searches all projects)",
    );

  json.bind(command, statusSchema, {
    text: () => statusCommand({ ...program.opts(), ...command.opts() }),
    json: () => statusReport(command.optsWithGlobals()),
  });
}
