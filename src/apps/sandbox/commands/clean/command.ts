import type { Command } from "commander";
import { cleanCommand } from "#modules/sandbox-containers/index.js";
import type { JsonRegistry } from "../../json.js";
import { schema } from "./schema.js";

export function registerCleanCommand(program: Command, json: JsonRegistry) {
  const command = program
    .command("clean")
    .description("Remove containers, volumes, and dangling images")
    .option("-a, --all", "Remove all containers (including running)")
    .option("-d, --data", "Also remove persistent data")
    .option("-f, --force", "Skip confirmation prompts");

  json.report(command, schema, {
    project: true,
    text: async () => {
      await cleanCommand({ ...program.opts(), ...command.opts() });
    },
    json: () => cleanCommand(command.optsWithGlobals(), true),
  });
}
