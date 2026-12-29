import type { Command } from "commander";
import { z } from "zod";
import { getVersion } from "#modules/self-update/index.js";
import { getTerminal } from "#platform/terminal/index.js";
import { capabilities, type JsonRegistry } from "../json.js";
import { result } from "./schema-fields.js";

const versionSchema = z.object({
  ...result,
  version: z.string(),
  commands: z.array(z.string()),
  capabilities: z.record(
    z.string(),
    z.enum(["json", "passthrough", "interactive", "text"]),
  ),
});

const schemasSchema = z.object({
  ...result,
  schemas: z.record(z.string(), z.record(z.string(), z.unknown())),
});

export function registerDiscoveryCommands(
  program: Command,
  json: JsonRegistry,
) {
  const version = program.command("version").description("Show CLI version");
  json.report(version, versionSchema, {
    host: false,
    text: () => {
      getTerminal().stdout.write(`${getVersion()}\n`);
    },
    json: () => ({
      version: getVersion(),
      commands: json.commands(),
      capabilities: capabilities(program),
    }),
  });

  const schemas = program.command("schemas").description("List JSON commands");
  json.report(schemas, schemasSchema, {
    host: false,
    text: () => {
      getTerminal().stdout.write(`${json.commands().join("\n")}\n`);
    },
    json: () => ({ schemas: json.schemas() }),
  });
}
