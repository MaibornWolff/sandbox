import type { Command } from "commander";
import { stopCommand } from "#modules/sandbox-containers/index.js";
import type { JsonRegistry } from "../../json.js";
import { schema } from "./schema.js";

export function registerStopCommand(program: Command, json: JsonRegistry) {
  const command = program
    .command("stop")
    .description("Stop and remove sandbox containers")
    .option(
      "-a, --all",
      "Stop all sandbox containers (not just current project)",
    )
    .option("-f, --force", "Skip confirmation prompt");

  json.report(command, schema, {
    project: true,
    text: async () => {
      await stopCommand({ ...program.opts(), ...command.opts() });
    },
    json: () => stopCommand(command.optsWithGlobals(), true),
  });
}
