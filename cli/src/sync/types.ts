export interface LockfileCredentials {
  workerUrl: string;
  token: string;
}

export interface PushLockfileOptions {
  /** Defaults to this machine's ID when omitted, read when pushing under the machine ID lock. */
  machine?: string;
  /** Lockfile kind, or `all` / omitted to push every known local kind path that exists. */
  kind?: string;
  /** Required unless kind is `all` (or omitted). */
  path?: string;
  ifMatch?: string;
  /** Reclaim the machine ID from the fingerprint that holds it, such as after a reinstall. */
  takeOver?: boolean;
  credentials?: LockfileCredentials;
}

export interface PullLockfileOptions {
  /** Defaults to the configured/auto machine id when omitted. */
  machine?: string;
  /** Lockfile kind, or `all` / omitted to pull every kind tracked for the machine. */
  kind?: string;
  outPath?: string;
}

export interface HistoryLockfileOptions {
  /** Defaults to the configured/auto machine id when omitted. */
  machine?: string;
  /** Lockfile kind, or `all` / omitted to show history for every tracked kind. */
  kind?: string;
}

export interface ListLockfileOptions {
  /** Defaults to the configured/auto machine id when omitted. */
  machine?: string;
}

export interface CliRequestInit {
  body?: ArrayBuffer | Uint8Array;
  headers?: Record<string, string>;
  /** Omitted for GET. Writes carry this machine's fingerprint. */
  method?: "PUT" | "DELETE";
  /** Covers the headers and the whole body; defaults to 15 seconds. */
  timeoutMs?: number;
}
