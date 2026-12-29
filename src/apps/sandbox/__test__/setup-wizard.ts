import type { SandboxAppTest } from "./sandbox-app-test.js";

export async function confirmInitialAgents(app: SandboxAppTest): Promise<void> {
  await app.tui.waitForText("Select AI agents first");
  await app.tui.user.enter();
}

export async function reviewCapabilities(app: SandboxAppTest): Promise<void> {
  await app.tui.waitForText("Configure capabilities");
  await app.tui.user.type("G");
  await app.tui.user.enter();
  await app.tui.waitForText("Review capabilities");
  await app.tui.user.enter();
}

export async function openDiffActions(
  app: SandboxAppTest,
  fileName: string,
): Promise<void> {
  await app.tui.waitForText(`Do you want to update ${fileName}?`);
}

export async function confirmNetworkPreset(app: SandboxAppTest): Promise<void> {
  await app.tui.waitForText("Choose a network default:");
  await app.tui.user.enter();
}
