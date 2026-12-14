import { getClock, waitWithTimeout } from "#platform/clock/index.js";
import { getLogger } from "#platform/logging/index.js";
import type { SandboxImageBuildRequest } from "../sandbox-contract.js";

export async function reportProgress<T>(
  request: SandboxImageBuildRequest,
  message: string,
  work: () => Promise<T>,
) {
  if (request.output === "silent") return work();
  const logger = getLogger();
  const clock = getClock();
  const start = clock.now();
  logger.info(`${message}...`);
  const completion = work();
  while (true) {
    const result = await waitWithTimeout(completion, {
      clock,
      milliseconds: 15_000,
    });
    if (result.completed) return result.value;
    logger.info(
      `${message} (${Math.floor((clock.now() - start) / 1000)}s elapsed)...`,
    );
  }
}
