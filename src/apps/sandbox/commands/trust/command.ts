import type { Command } from "commander";
import {
  getConfigurationService,
  trustSchema,
} from "#modules/configuration/index.js";
import type { JsonRegistry } from "../../json.js";

export function registerTrustCommand(program: Command, json: JsonRegistry) {
  const trust = program
    .command("trust")
    .description("Inspect project permissions or approve a reviewed hash")
    .option("--approve <hash>", "Approve only this project hash");

  json.bind(trust, trustSchema, {
    json: () => getConfigurationService().reviewProject(trust.opts().approve),
  });
}
