import chalk from "chalk";
import {
  getConfigurationService,
  getGlobalConfigPath,
  loadTomlConfig,
  validateConfig,
} from "#modules/configuration/index.js";
import {
  type BuildImagesResult,
  buildImages,
} from "#modules/sandbox-images/index.js";
import type { SandboxRuntimeSelection } from "#platform/container-runtime/index.js";
import { getLogger } from "#platform/logging/index.js";
import { getTerminal } from "#platform/terminal/index.js";
import { generateProjectSlug } from "#shared/text/index.js";
import type { SandboxContext } from "../sandbox-context.js";
import type { SandboxOptions } from "../sandbox-options.js";

function writeErrorLine(message: string): void {
  getTerminal().stderr.write(`${message}\n`);
}

function displayConfigWarnings(silent: boolean): void {
  if (silent) return;
  const tomlConfig = loadTomlConfig(getGlobalConfigPath());
  if (!tomlConfig) return;

  const validation = validateConfig(tomlConfig);
  if (validation.warnings.length === 0) return;

  writeErrorLine(chalk.yellow("⚠️  Configuration warnings:"));
  for (const warning of validation.warnings) {
    writeErrorLine(chalk.yellow(`   ${warning}`));
  }
  if (validation.suggestRegenerate) {
    writeErrorLine(
      chalk.dim(
        '   Run "sandbox init" and select "config.toml" to regenerate with updated defaults.\n',
      ),
    );
  }
}

export async function prepareSandboxEnvironment(
  services: SandboxRuntimeSelection,
  ctx: SandboxContext,
  cliOptions: SandboxOptions,
  useVerboseTiming: boolean,
  silent: boolean,
): Promise<BuildImagesResult> {
  const logger = getLogger();
  displayConfigWarnings(silent);
  logger.debug("Checking runtime host availability");
  await services.runtime.ensureHostReady();

  const skipBuild = cliOptions.build === false;
  const label = skipBuild ? "Image resolution" : "Image checks and builds";
  if (useVerboseTiming) logger.startTiming(label);
  const build = () =>
    buildImages(
      services,
      { projectRoot: ctx.projectRoot, noBuild: skipBuild },
      silent,
    );
  const buildResult = ctx.hostNetwork
    ? await services.runtime.withInstanceStartup(async () => {
        getConfigurationService().verifyProjectTrust(
          ctx.projectRoot,
          ctx.projectTrustHash,
        );
        return build();
      }, generateProjectSlug(ctx.projectRoot))
    : await build();
  if (useVerboseTiming) logger.endTiming(label);
  return buildResult;
}
