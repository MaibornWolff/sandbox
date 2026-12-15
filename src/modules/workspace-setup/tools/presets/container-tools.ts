import { defineCategory } from "../category-definition.js";
import { definePreset } from "../preset-definition.js";

const containerTools = defineCategory({
  id: "container-tools",
  name: "Container tools",
  section: "tools",
  description: "Install tools to run containers or nested VMs in a workspace.",
});

export const containerToolsPreset = definePreset(containerTools, [
  {
    id: "docker",
    name: "Docker",
    description: "Install Docker, BuildKit and Compose in the workspace.",
    category: containerTools,
    imageSetup: { engine: "docker" },
  },
  {
    id: "podman",
    name: "Podman",
    description: "Install Podman in the workspace.",
    category: containerTools,
    imageSetup: { engine: "podman" },
  },
  {
    id: "microsandbox",
    name: "Microsandbox",
    aliases: ["msb"],
    description: "Install the Linux msb CLI. Running nested VMs requires KVM.",
    category: containerTools,
    imageSetup: { engine: "microsandbox" },
  },
]);
