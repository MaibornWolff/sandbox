import { createToolRegistry } from "./preset-definition.js";
import { PRESET_REGISTRY } from "./presets/index.js";

export const TOOL_REGISTRY = createToolRegistry(PRESET_REGISTRY);

export const PROJECT_TOOL_REGISTRY = TOOL_REGISTRY.filter(
  (tool) => !tool.imageSetup?.engine,
);
