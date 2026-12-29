import type { Command } from "commander";
import { doctorCommand, doctorReport } from "#modules/diagnostics/index.js";
import type { JsonRegistry } from "../../json.js";
import { schema } from "./schema.js";

export function registerDoctorCommand(program: Command, json: JsonRegistry) {
  const command = program
    .command("doctor")
    .description("Check sandbox configuration and environment");

  json.report(command, schema, {
    text: () => doctorCommand(),
    json: () => doctorReport(),
  });
}
