import type { SandboxAppTest } from "./sandbox-app-test.js";

export async function givenLayeredProject(app: SandboxAppTest): Promise<void> {
  app.global.writeDockerfile("FROM sandbox-base:latest\nRUN echo user\n");
  app.project.writeDockerfile("FROM sandbox-user:latest\nRUN echo project\n");
  await app.project.givenConfig({ allowNetwork: [] });
}
