export {
  autoMachineId,
  hostSystemTriple,
  MACHINE_ID_PATTERN,
  suggestMachineIds,
} from "@/config/machine-id";
export { ensureStateRoot, loadConfig } from "@/config/load";
export { normalizeGitRepository, validateGitRef } from "@/config/git";
export { configuredProfile } from "@/config/profile";
export { configFilePath, defaultStateRoot, sparseSourceRoot, stateRoot } from "@/config/paths";
export { resolveOutfittingRepo, validateOutfittingRepo, type OutfittingRepo } from "@/config/repo";
export { type ManagerConfig } from "@/config/types";
