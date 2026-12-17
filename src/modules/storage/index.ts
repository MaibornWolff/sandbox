/** @lintignore Public storage mount contract. */
export type { Mount, PersistentMount } from "./mount.js";
export {
  getGlobalPersistDir,
  getProjectPersistDir,
  projectDiskKey,
} from "./persistence-paths.js";
export {
  getPersistentMounts,
  type VolumeTarget,
} from "./persistent-mount-resolution.js";
