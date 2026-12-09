/** Bindings for the Outfitting Manager API worker (lockfile storage). */
interface Env {
  LOCKFILES: KVNamespace;
  DB: D1Database;
  OUTFITTING_SYNC_TOKEN: SecretsStoreSecret;
}
