// Model of `sync rename` (cli/src/sync/rename.ts) for one lockfile kind, nix, while one
// `nix switch` or `nix update` (cli/src/update/nix/run.ts) runs on the same machine. Each
// action is one Worker request or one local file write. The Worker side follows
// api/src/lockfiles.ts and deleteMachine in api/src/machines.ts: a PUT with If-Match lands only
// while the head still equals it, and a machine is deleted only while its head is the one named.
//
// The machine ID lock (withMachineIdLock in cli/src/sync/machine.ts) keeps a publish's read of
// machine_id and its PUT apart from the rename's write of machine_id and its delete. Without it,
// a `nix switch`, which publishes without If-Match, that reads the old ID just before the rename
// writes the new one and PUTs after the delete brings the old ID back with the newer lock.
//
// Run: npx tla cli/models/rename.tla.ts

type Id = "old" | "new";
type Lock = "none" | "L0" | "L1";
type RenameStep = "idle" | "source" | "target" | "put" | "config" | "delete" | "clear";

// Worker: the current nix lock of each machine ID.
const heads: { old: Lock; new: Lock } = { old: "L0", new: "none" };

// config.toml's machine_id, and whether Home Manager owns config.toml (a symlink).
let machineId: Id = "old";
// oxlint-disable-next-line no-unassigned-vars -- tla-ts starts a `let` without a value at every value of its type.
let managed!: boolean;
// Home Manager applied an outfitting.json naming the new ID only after rename asked for it.
let asked = false;

// The rename: its pending file and the hash it records as copied, its step, what it read of each
// ID this run, and completion.
let pending = false;
let copied: Lock = "none";
let renameStep: RenameStep = "idle";
let source: Lock = "none";
let target: Lock = "none";
let renamed = false;

// One Nix command: its If-Match, read at startup, and the machine ID it reads when publishing.
let pushStep: "idle" | "read" | "put" | "done" = "idle";
let pushIfMatch: Lock = "none";
let pushId: Id = "old";
let published = false;
// A Nix recovery checkpoint left by an update whose publish was refused.
let checkpoint = false;

// The machine ID lock, and who holds it.
let lock: "none" | "push" | "rename" = "none";

// renameMachine: read the pending file; a new rename checks the target and records itself.
export const renameStart = () => {
  if (renameStep !== "idle" || renamed) {
    return;
  }
  if (!pending) {
    if (heads.new !== "none" || checkpoint) {
      return;
    }
    pending = true;
  }
  renameStep = "source";
};

// copyLockfiles: GET the old ID's lockfile, then the new ID's.
export const renameSource = () => {
  if (renameStep !== "source") {
    return;
  }
  source = heads.old;
  renameStep = "target";
};

export const renameTarget = () => {
  if (renameStep !== "target") {
    return;
  }
  target = heads.new;
  renameStep = "put";
};

// copyLockfiles: copy when they differ, with If-Match on what was copied before, and record it.
// Both changed since the copy: stop, and let a person decide.
export const renamePut = () => {
  if (renameStep !== "put") {
    return;
  }
  if (source === "none" || target === source) {
    copied = source;
    renameStep = "config";
    return;
  }
  if (target !== "none" && target !== copied) {
    renameStep = "idle";
    return;
  }
  if (copied !== "none" && heads.new !== copied) {
    renameStep = "idle";
    return;
  }
  heads.new = source;
  copied = source;
  renameStep = "config";
};

// Take the lock, then writeMachineId: a managed config.toml stops here and asks for
// outfitting.json to change.
export const renameConfig = () => {
  if (renameStep !== "config" || lock !== "none") {
    return;
  }
  if (machineId === "old") {
    if (managed) {
      asked = true;
      renameStep = "idle";
      return;
    }
    machineId = "new";
  }
  lock = "rename";
  renameStep = "delete";
};

// forgetOldId: DELETE /machines/old naming the head it copied; 412 when it changed since.
export const renameDelete = () => {
  if (renameStep !== "delete") {
    return;
  }
  lock = "none";
  if (heads.old !== source) {
    renameStep = "idle";
    return;
  }
  heads.old = "none";
  renameStep = "clear";
};

// rm the pending file.
export const renameClear = () => {
  if (renameStep !== "clear") {
    return;
  }
  pending = false;
  renamed = true;
  renameStep = "idle";
};

// The rename process dies, or a request fails, between any two steps.
// A crashed holder's lock is broken by the next process that needs it.
export const renameCrash = () => {
  if (renameStep === "idle") {
    return;
  }
  if (lock === "rename") {
    lock = "none";
  }
  renameStep = "idle";
};

// Home Manager switches to the outfitting.json that names the new ID.
export const applyConfig = () => {
  if (!managed || !asked || machineId === "new") {
    return;
  }
  machineId = "new";
};

// updateNix: `nix update` takes the current head as its If-Match when it starts.
export const pushStart = (update: boolean) => {
  if (pushStep !== "idle" || checkpoint) {
    return;
  }
  pushIfMatch = update ? heads[machineId] : "none";
  pushStep = "read";
};

// withThisMachineId: take the lock and read config.toml after the build and activation.
export const pushRead = () => {
  if (pushStep !== "read" || lock !== "none") {
    return;
  }
  lock = "push";
  pushId = machineId;
  pushStep = "put";
};

// pushLockfile, then release the lock; a refused update leaves a checkpoint.
export const pushPut = () => {
  if (pushStep !== "put") {
    return;
  }
  lock = "none";
  const head = heads[pushId];
  if (head === "L1" || pushIfMatch === "none" || head === pushIfMatch) {
    heads[pushId] = "L1";
    published = true;
  } else {
    checkpoint = true;
  }
  pushStep = "done";
};

// recover nix: publish the checkpoint under the current machine ID with the same If-Match.
export const recover = () => {
  if (!checkpoint || lock !== "none") {
    return;
  }
  const head = heads[machineId];
  if (head === "L1" || head === pushIfMatch) {
    heads[machineId] = "L1";
    published = true;
    checkpoint = false;
  }
};

// After the rename, the new ID holds the newest lock this machine published.
export const noLostLock = () =>
  !(renamed && pushStep === "done" && published && heads.new !== "L1");

// After the rename, the old ID stays gone.
export const noGhostId = () => !(renamed && pushStep === "done" && heads.old !== "none");

// Without any Nix command, the rename keeps the lock.
export const lockSurvives = () => !renamed || heads.new !== "none";
