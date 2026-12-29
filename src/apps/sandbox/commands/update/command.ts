import { type Command, Option } from "commander";
import { updateCommand, updateReport } from "#modules/self-update/index.js";
import type { JsonRegistry } from "../../json.js";
import { schema } from "./schema.js";

export function registerUpdateCommand(program: Command, json: JsonRegistry) {
  const command = program
    .command("update")
    .description("Update sandbox CLI to latest version")
    .addOption(
      new Option(
        "--install <version>",
        "JSON: install this reviewed version",
      ).conflicts("skip"),
    )
    .option("--skip", "JSON: decline this update");

  json.report(command, schema, {
    text: async () => {
      const options = command.opts();
      if (options.install !== undefined || options.skip)
        throw new Error("Use --json with --install or --skip.");
      await updateCommand();
    },
    json: () => updateReport(command.opts()),
  });
}
