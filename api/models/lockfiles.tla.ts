// Model of lockfile promotion for one machine and kind (api/src/lockfiles.ts and
// deleteMachine in api/src/machines.ts). Each action is one awaited call in the
// Worker: a D1 read, a KV write, or one D1 batch, which D1 runs as a transaction.
// Requests interleave between those calls. KV is modeled as strongly consistent.
//
// Run: npx tla api/models/lockfiles.tla.ts

type Hash = "h1" | "h2";
type Head = Hash | "none";
type Client = "a" | "b";
type PushStep = "idle" | "put" | "batch" | "reread";

// D1: lockfile_heads, lockfiles rows, and KV blobs for this machine and kind.
let head: Head = "none";
let rows = { h1: false, h2: false };
/* oxlint-disable prefer-const -- tla-ts models only a top-level `let` as state. */
let blobs = { h1: false, h2: false };

// Two concurrent PUT /lockfiles/:machine/:kind requests.
let pushStep: { a: PushStep; b: PushStep } = { a: "idle", b: "idle" };
let pushHash: { a: Hash; b: Hash } = { a: "h1", b: "h1" };
let pushParent: { a: Head; b: Head } = { a: "none", b: "none" };
/* oxlint-enable prefer-const */

// One DELETE /lockfiles/:machine/:kind/:hash request.
let versionStep: "idle" | "batch" = "idle";
let versionHash: Hash = "h1";

// One DELETE /machines/:machine request and the head it names.
let machineStep: "idle" | "batch" = "idle";
let machineHead: Head = "none";

// storeAndPromote: currentHead(); return ok when it already equals the hash.
export const pushStart = (c: Client, hash: Hash, parent: Head) => {
  if (pushStep[c] !== "idle") {
    return;
  }
  pushHash[c] = hash;
  pushParent[c] = parent;
  if (head === hash) {
    return;
  }
  pushStep[c] = "put";
};

// storeAndPromote: LOCKFILES.put(lockfileKey(...), content).
export const pushPut = (c: Client) => {
  if (pushStep[c] !== "put") {
    return;
  }
  blobs[pushHash[c]] = true;
  pushStep[c] = "batch";
};

// storeAndPromote: DB.batch of the lockfiles row, promotion, and head upsert,
// each guarded by `parent IS NULL OR head = parent`.
export const pushBatch = (c: Client) => {
  if (pushStep[c] !== "batch") {
    return;
  }
  if (pushParent[c] === "none" || head === pushParent[c]) {
    rows[pushHash[c]] = true;
    head = pushHash[c];
    pushStep[c] = "idle";
    return;
  }
  pushStep[c] = "reread";
};

// storeAndPromote: currentHead() after a batch that changed nothing; ok or 412.
export const pushReread = (c: Client) => {
  if (pushStep[c] !== "reread") {
    return;
  }
  pushStep[c] = "idle";
};

// deleteLockfileVersion: SELECT the row; 404 when it is missing.
export const versionStart = (hash: Hash) => {
  if (versionStep !== "idle") {
    return;
  }
  if (!rows[hash]) {
    return;
  }
  versionHash = hash;
  versionStep = "batch";
};

// deleteLockfileVersion: DB.batch deleting promotions and the row unless it is the head.
// The KV blob stays.
export const versionBatch = () => {
  if (versionStep !== "batch") {
    return;
  }
  if (head !== versionHash) {
    rows[versionHash] = false;
  }
  versionStep = "idle";
};

// DELETE /machines: the caller reads the head it expects, such as `sync rename` copying it.
export const machineRead = () => {
  if (machineStep !== "idle") {
    return;
  }
  machineHead = head;
  machineStep = "batch";
};

// deleteMachine: one DB.batch deleting heads, promotions, and rows while the head is the one
// named, else nothing. The KV blobs stay.
export const machineBatch = () => {
  if (machineStep !== "batch") {
    return;
  }
  if (head === machineHead) {
    head = "none";
    rows = { h1: false, h2: false };
  }
  machineStep = "idle";
};

// The foreign key from lockfile_heads to lockfiles.
export const headHasRow = () => head === "none" || rows[head];

// GET /lockfiles/:machine/:kind answers 500 "Lockfile blob is unavailable" otherwise.
export const headHasBlob = () => head === "none" || blobs[head];
