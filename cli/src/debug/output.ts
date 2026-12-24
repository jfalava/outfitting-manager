import { withActivity, withProgress } from "@jfalava/ui-effect-cli/progress";
import type { JsonValue, RestartsSection } from "@outfitting/contract";
import { Console, DateTime, Effect } from "effect";
import type { Schema } from "effect";
import { stringify } from "smol-toml";

import {
  formatAccepted,
  formatMaintenance,
  formatNothingRan,
  formatRejected,
  formatRestored,
  formatRun,
  formatSnapshots,
  formatStatus,
} from "@/backups/display";
import { formatLaunchAgent } from "@/backups/launchd";
import { secretNames } from "@/backups/model";
import type { JobState, SnapshotMetadata } from "@/backups/model";
import type { SettingsData } from "@/backups/settings";
import { formatSystemdUnits } from "@/backups/systemd";
import { formatScheduledTask } from "@/backups/windows";
import { printDiff } from "@/commands/diff";
import { printProvisioned } from "@/commands/provision";
import { formatStatusConfiguration } from "@/commands/status";
import type { ManagerConfig } from "@/config/types";
import { printFaceTable, printInventoryFaces } from "@/fonts/display";
import { inventoryFromFaces } from "@/fonts/inventory";
import type { PlannedFace } from "@/fonts/plan";
import { printRepopulateResult } from "@/fonts/repopulate";
import type { HostPlatform } from "@/platform";
import { logCommandOutput } from "@/process";
import { formatFleet, formatMachineView } from "@/report/display";
import { refreshingMessage } from "@/report/refresh";
import { parseByorContract } from "@/source/contract";
import {
  printLockfileHistory,
  printLockfileKinds,
  printLockfilePull,
  printLockfilePush,
  printNoLocalLockfiles,
} from "@/sync/display";
import { removeOutput } from "@/sync/remove";
import { renameOutput } from "@/sync/rename";
import { ui } from "@/ui";

export interface OutputPreview {
  readonly path: string;
  readonly empty?: boolean;
  readonly input?: "permission" | "question" | "auth";
  readonly render: (empty: boolean, delay: number) => Effect.Effect<void, Schema.SchemaError>;
}

const HASH = "a31d8f924ae78011cfa6a64dc5df22871c6f1f2c67de637654b2b66366c50192";
const TIME = "2026-10-26T10:00:00Z";
const API = "https://outfitting.example.test/api";
const architectures = { macos: "arm64", linux: "arm64", nixos: "arm64", windows: "x64" };
const nixLabels = { linux: "Home Manager", nixos: "NixOS system", macos: "nix-darwin" };
/** Commands the NixOS command tree leaves out: the system flake owns packages and fonts. */
const NIXOS_EXCLUDED = /^(apply|update|diff|fonts)\b/;
const faces: PlannedFace[] = [
  {
    family: "Example Sans",
    style: "Regular",
    postscriptName: "ExampleSans-Regular",
    path: "fonts/example-sans/example-sans-regular.otf",
    change: "added",
  },
  {
    family: "Example Sans",
    style: "Bold Italic",
    postscriptName: "ExampleSans-BoldItalic",
    path: "fonts/example-sans/example-sans-bold-italic.otf",
    change: "replaced",
  },
  {
    family: "Example Mono",
    style: "Medium",
    postscriptName: "ExampleMono-Medium",
    path: "fonts/example-mono/example-mono-medium.ttf",
    change: "removed",
  },
];

const lines = (...values: string[]) => Console.log(values.join("\n"));
const json = (value: JsonValue) => Console.log(JSON.stringify(value, null, 2));
const activity = (label: string, delay: number) => withActivity(label, Effect.sleep(delay));
const sample = (
  path: string,
  render: OutputPreview["render"],
  extra: Pick<OutputPreview, "empty" | "input"> = {},
): OutputPreview => ({ path, render, ...extra });

function previewPaths(platform: HostPlatform) {
  const home =
    platform === "windows"
      ? "C:/Users/preview"
      : platform === "macos"
        ? "/Users/preview"
        : "/home/preview";
  return { home, source: `${home}/Developer/outfitting`, state: `${home}/.outfitting` };
}

function backupSettings(platform: HostPlatform) {
  const { home, source, state } = previewPaths(platform);
  return {
    repoRoot: source,
    configPath: `${state}/config.toml`,
    backupProfile: "personal",
    home,
    account: "preview",
    hostname: "preview-workstation",
    rustic: `${home}/bin/rustic`,
    stateDirectory: `${state}/backups`,
    logDirectory: `${state}/logs`,
    logFile: `${state}/logs/rustic.log`,
    credentials: {
      "access-key": "preview-access",
      "secret-key": "preview-secret",
      "repository-password": "preview-repository",
      "alert-token": "preview-alert",
    },
    scheduleLabel: "dev.example.outfitting.backups",
    alert: { protocol: "disabled" },
    repository: "s3:https://backup.example.test/personal",
    profile: {
      repository: { repository: "s3:https://backup.example.test/personal" },
      forget: { "keep-daily": 7 },
      backup: {
        snapshots: [
          {
            name: "documents",
            sources: [`${home}/Documents`],
            tags: ["documents"],
            "skip-if-unchanged": true,
          },
        ],
      },
    },
    jobs: ["documents"],
    dailyHour: platform === "windows" ? 9 : platform === "linux" ? 0 : 10,
    intervalHours: 24,
    jobPolicies: {},
    sources: { documents: [`${home}/Documents`] },
    environment: { USERDOMAIN: "PREVIEW", SystemRoot: "C:/Windows" },
  } satisfies SettingsData;
}

/** Fixed report data only. Never enter real command handlers, even with --dry-run. */
export function outputPreviews(platform: HostPlatform): OutputPreview[] {
  const { source, state } = previewPaths(platform);
  const machine = `preview:${architectures[platform]}-${platform}`;
  const kind =
    platform === "macos" ? "homebrew-inventory" : platform === "windows" ? "windows" : "nix";
  const manager = platform === "macos" ? "brew" : platform === "windows" ? "winget" : "apt";
  const config: ManagerConfig = {
    configPath: `${state}/config.toml`,
    stateRoot: state,
    machineId: machine,
    machineIdOverridden: false,
    source: { kind: "local", path: source },
  };
  const inventory = inventoryFromFaces(faces, HASH, 24_680);
  const sampleConfig = stringify({
    schema: 2,
    source: { kind: "local", path: source },
    [platform]:
      platform === "windows" ? { profiles: ["workstation", "shared"] } : { profile: "workstation" },
  });
  const manifest = parseByorContract({
    schema: 3,
    profiles: {
      workstation: {
        linux: { apt: { manifest: "linux/packages.txt" } },
        macos: {
          nix: { flake: "nix", attribute: "darwinConfigurations.workstation.system" },
          paths: [],
        },
        windows: { winget: { manifest: "windows/workstation.json" } },
      },
    },
  });

  const previews: OutputPreview[] = [
    sample("init", (_empty, delay) =>
      Effect.gen(function* () {
        yield* lines(
          ui.success(`State root ready: ${state}`),
          ui.muted(`machine id: ${machine}`),
          ui.muted(`config: ${config.configPath}`),
        );
        yield* activity("Validating cached source", delay);
        yield* lines(
          ui.success(`Source path: ${source}`),
          "",
          ui.muted(
            platform === "macos"
              ? "Next: outfitting-manager nix switch, then outfitting-manager apply"
              : "Next: outfitting-manager apply",
          ),
        );
      }),
    ),
    sample(
      "config wizard",
      () => lines("", ui.heading("Review the new config.toml:"), sampleConfig),
      { input: "question" },
    ),
    sample(
      "config manifest",
      () =>
        lines(
          "",
          ui.heading("Review outfitting.json:"),
          `${JSON.stringify(manifest, null, 2)}\n`,
          ui.success(`Repo manifest written: ${source}/outfitting.json`),
        ),
      { input: "permission" },
    ),
    sample("source path", () => Console.log(source)),
    sample(
      "status",
      (empty) =>
        lines(
          ...formatStatusConfiguration(
            platform,
            { ...config, source: empty ? undefined : config.source },
            {
              architecture: architectures[platform],
              profile: empty ? "not selected" : "workstation",
              inferredMachineId: machine,
            },
          ),
          ...(empty
            ? ["Source checkout: not configured"]
            : [`Source: ${source}`, "Source checkout: dirty", "Git: main...origin/main"]),
        ),
      { empty: true },
    ),
    sample("validate", () =>
      lines(
        ui.success(`BYOR contract valid: ${source}`),
        `platform: ${platform}`,
        platform === "windows" ? "profiles: workstation, shared" : "profile: workstation",
        platform === "linux"
          ? "backends: apt, nix"
          : platform === "macos"
            ? "flake: nix\nattribute: darwinConfigurations.workstation.system"
            : platform === "nixos"
              ? "flake: nixos\nattribute: nixosConfigurations.workstation.config.system.build.toplevel"
              : "winget: workstation=windows/workstation.json, shared=windows/shared.json",
      ),
    ),
    sample(
      "diff",
      (empty) =>
        printDiff({
          platform: platform === "nixos" ? "linux" : platform,
          source,
          sections: [
            {
              manager,
              status: empty ? "same" : "different",
              missing: empty ? [] : ["ripgrep", "fd"],
              extra: empty ? [] : ["legacy-tool"],
              changed: empty ? [] : ["git: 2.48 → 2.49"],
            },
          ],
          differences: !empty,
          unavailable: false,
        }),
      { empty: true },
    ),
    sample(
      "apply",
      (empty, delay) =>
        Effect.gen(function* () {
          if (empty) {
            yield* lines(ui.muted("No package changes."));
            return;
          }
          yield* lines(
            ui.heading(
              platform === "windows"
                ? "Windows apply plan:"
                : platform === "macos"
                  ? "Reading selected Homebrew Brewfile…"
                  : "Packages to be installed:",
            ),
            `  install ${manager}: ripgrep`,
            `  install ${manager}: fd`,
          );
          yield* withProgress(
            `${platform === "macos" ? "Homebrew" : platform === "windows" ? "Windows" : "Linux"} apply`,
            3,
            (progress) =>
              Effect.gen(function* () {
                yield* progress.track("Refreshing package metadata", Effect.sleep(delay));
                yield* progress.track("Installing ripgrep", Effect.sleep(delay));
                yield* Effect.sync(() =>
                  logCommandOutput(progress, {
                    code: 0,
                    stdout: "Installed ripgrep 14.1.1\n",
                    stderr: "Sample package-manager note.\n",
                  }),
                );
                yield* progress.track("Installing fd", Effect.sleep(delay));
              }),
          );
          yield* lines(
            ui.success(
              platform === "macos"
                ? "Homebrew apply complete."
                : platform === "windows"
                  ? "Windows declarations applied locally."
                  : "Linux apt profile applied (workstation).",
            ),
          );
        }),
      { empty: true, input: platform === "macos" ? undefined : "permission" },
    ),
    sample("update", (_empty, delay) =>
      Effect.gen(function* () {
        const stages =
          platform === "macos"
            ? ["brew update", "brew upgrade", "brew upgrade --cask"]
            : platform === "windows"
              ? ["Updating WinGet packages"]
              : ["Updating installed Linux packages with apt"];
        for (const stage of stages) {
          yield* lines(ui.heading(`${stage}…`));
          yield* activity(stage, delay);
        }
        yield* lines(
          ui.success(
            platform === "macos"
              ? "Homebrew update complete."
              : platform === "linux"
                ? "Linux apt update complete."
                : "WinGet update complete.",
          ),
        );
      }),
    ),
    sample("sync configure worker", () => lines(ui.success(`Stored Worker URL: ${ui.key(API)}`)), {
      input: "question",
    }),
    sample(
      "sync configure token",
      () => lines(ui.success("Stored API token in your OS keychain.")),
      { input: "auth" },
    ),
    sample(
      "sync list",
      (empty) => printLockfileKinds(machine, empty ? [] : [kind, "private-fonts"]),
      { empty: true },
    ),
    sample(
      "sync history",
      (empty) =>
        printLockfileHistory(
          machine,
          kind,
          empty
            ? []
            : [
                { hash: HASH, size: 1274, created_at: TIME },
                { hash: "d".repeat(64), size: 968, created_at: "2026-10-25T10:00:00Z" },
              ],
        ),
      { empty: true },
    ),
    sample(
      "sync push",
      (empty) =>
        empty
          ? printNoLocalLockfiles(machine, [kind])
          : printLockfilePush(machine, kind, { hash: HASH, size: 1274 }),
      { empty: true },
    ),
    sample(
      "sync pull",
      (empty) =>
        empty
          ? printLockfileKinds(machine, [])
          : printLockfilePull(machine, kind, `${state}/${kind}.lock`, 1274),
      { empty: true },
    ),
    sample("sync rename", () =>
      lines(
        renameOutput.copied(machine, "preview-box", kind),
        renameOutput.configured(`${state}/config.toml`, "preview-box"),
        renameOutput.renamed(machine, "preview-box"),
      ),
    ),
    sample(
      "fonts configure-endpoint",
      () =>
        lines(
          ui.success(`Stored R2 endpoint: ${ui.key("https://preview.r2.cloudflarestorage.com")}`),
        ),
      { input: "question" },
    ),
    sample(
      "fonts configure-credentials",
      () => lines(ui.success("Stored R2 credentials in your OS keychain.")),
      { input: "auth" },
    ),
    sample(
      "fonts list",
      (empty) =>
        empty
          ? lines(ui.muted("No private-fonts inventory is stored yet."))
          : Effect.gen(function* () {
              yield* lines(
                ui.muted(`${inventory.archive.key}  ${HASH}  (${inventory.archive.size} bytes)`),
              );
              yield* printInventoryFaces(faces);
            }),
      { empty: true },
    ),
    sample(
      "fonts repopulate",
      (empty) => printRepopulateResult({ inventory, wrote: !empty }, false),
      { empty: true },
    ),
    sample("tui", () =>
      lines(ui.muted("Full-screen list of every command; it prints nothing when it exits.")),
    ),
    ...["publish", "remove"].map((action) =>
      sample(
        `fonts ${action}`,
        (empty) =>
          Effect.gen(function* () {
            yield* printFaceTable(
              empty
                ? []
                : faces.map((face) => ({
                    ...face,
                    change: action === "remove" ? "removed" : face.change,
                  })),
            );
            if (action === "publish" && !empty) {
              yield* lines(
                ui.muted(
                  "Skipped TTF/ExampleSans-Regular.ttf: same face as OTF/ExampleSans-Regular.otf.",
                ),
                ui.muted(
                  "Skipped variable variable/ExampleSans[wght].ttf: static OTF/ExampleSans-Regular.otf has its PostScript name.",
                ),
                ui.muted("Skipped files that are not OpenType fonts: 4 .woff2, 1 .txt."),
              );
            }
            yield* lines(ui.muted("Dry run: skipped R2 upload and lockfile inventory."));
          }),
        { empty: true, input: "permission" },
      ),
    ),
    sample("provision", () =>
      Effect.sync(() =>
        printProvisioned(API, {
          stackName: "OutfittingPreview",
          workers: { api: "preview-api", router: "preview-router" },
          domain: "outfitting.example.test",
          configPath: `${source}/outfitting.deploy.json`,
          kvTitle: "preview-lockfiles",
          databaseName: "preview-lockfiles",
          privateFontsBucket: "preview-fonts",
        }),
      ),
    ),
    sample(
      "self-update",
      (empty, delay) =>
        empty
          ? lines(ui.success("outfitting-manager 0.8.0 is already up to date."))
          : Effect.gen(function* () {
              yield* lines("Updating outfitting-manager 0.7.0 → 0.8.0…");
              yield* activity("Downloading release", delay);
              yield* lines(ui.success("Installed outfitting-manager 0.8.0."));
            }),
      { empty: true },
    ),
  ];

  return [...previews, ...platformPreviews(platform), ...backupPreviews(platform)]
    .filter((preview) => platform !== "nixos" || !NIXOS_EXCLUDED.test(preview.path))
    .toSorted((a, b) => a.path.localeCompare(b.path));
}

function platformPreviews(platform: HostPlatform): OutputPreview[] {
  const machine = `preview:${architectures[platform]}-${platform}`;
  const previews: OutputPreview[] = [];
  if (platform !== "windows") {
    const label = nixLabels[platform];
    for (const action of ["build", "test", "dry-run", "switch", "update"]) {
      previews.push(
        sample(
          `nix ${action}`,
          (_empty, delay) =>
            Effect.gen(function* () {
              yield* lines(
                ui.heading(
                  `${action === "test" ? "Testing" : action === "dry-run" ? "Dry-run" : "Building"} ${label}…`,
                ),
              );
              yield* activity(action === "update" ? "Updating flake inputs" : "Building", delay);
              if (action === "switch" || action === "update") {
                yield* lines(ui.heading(`Activating ${label}…`));
                yield* activity("Activating", delay);
              }
              yield* lines(
                ui.success(
                  action === "build"
                    ? "Built /nix/store/7z6x-preview-system"
                    : action === "test"
                      ? "Build successful — ready to switch."
                      : action === "dry-run"
                        ? "Dry-run complete."
                        : action === "update"
                          ? `Updated and switched ${label}.`
                          : `${label} switch complete.`,
                ),
              );
            }),
          platform === "macos" && (action === "switch" || action === "update")
            ? { input: "auth" }
            : {},
        ),
      );
    }
    previews.push(
      sample(
        "recover nix",
        (_empty, delay) =>
          Effect.gen(function* () {
            yield* lines(ui.heading(`Activating the recovered ${label} profile…`));
            yield* activity("Activating recovered profile", delay);
            yield* lines(
              ui.heading("Publishing the recovered Nix lock…"),
              ui.success("Nix recovery completed successfully."),
            );
          }),
        platform === "macos" ? { input: "auth" } : {},
      ),
    );
  }
  if (platform === "nixos") {
    const system = "/nix/store/7z6x-nixos-system-preview";
    previews.push(
      sample("nix rollback", (_empty, delay) =>
        Effect.gen(function* () {
          yield* lines(ui.heading("Switching to system generation 41…"), ui.muted(system));
          yield* activity("Rolling back", delay);
          yield* lines(ui.success("Rolled back to system generation 41."));
        }),
      ),
      sample("nix mark-safe", () =>
        lines(
          ui.heading("Marking the running system safe…"),
          ui.success(`Marked safe: ${system}`),
          ui.muted(
            "The next system switch adds it to the boot menu as NixOS - Profile 'outfitting_safe'.",
          ),
        ),
      ),
    );
  }
  if (platform === "macos") {
    previews.push(
      sample("homebrew inventory", (_empty, delay) =>
        Effect.gen(function* () {
          yield* lines(ui.heading("Capturing Homebrew inventory…"));
          yield* activity("Publishing Homebrew inventory", delay);
          yield* printLockfilePush(machine, "homebrew-inventory", { hash: HASH, size: 1274 });
          yield* lines(ui.success("Homebrew inventory stored."));
        }),
      ),
    );
  }
  previews.push(...statusPreviews(platform, machine));
  if (platform === "windows") {
    for (const backend of ["winget", "scoop"]) {
      for (const action of ["install", "uninstall"]) {
        previews.push(
          sample(`${backend} ${action}`, (_empty, delay) =>
            Effect.gen(function* () {
              yield* activity(
                `${backend} ${action} ${backend === "winget" ? "BurntSushi.ripgrep.MSVC" : "ripgrep"}`,
                delay,
              );
              yield* printLockfilePush(machine, "windows", { hash: HASH, size: 1274 });
            }),
          ),
        );
      }
    }
  }
  return previews;
}

/** What the restart check could find after an update: Rex and amp, or a kernel on Linux. */
export function restartSample(platform: HostPlatform): RestartsSection {
  const amp = {
    name: "amp",
    pid: 48_213,
    path: `${previewPaths(platform).home}/.local/bin/amp`,
    reason: "program file replaced since start",
  };
  if (platform === "windows") {
    return { reboot_required: false, programs: [amp] };
  }
  if (platform === "macos") {
    return {
      reboot_required: false,
      programs: [
        {
          name: "Rex",
          pid: 3149,
          path: "/Applications/Rex.app/Contents/MacOS/Rex",
          running: "2274",
          installed: "2275",
          reason: "app version differs from Info.plist",
        },
        amp,
      ],
    };
  }
  return {
    reboot_required: true,
    programs: [
      {
        name: "kernel",
        running: "6.12.4",
        installed: "6.12.6",
        reason: "running kernel differs from the installed one",
      },
      amp,
    ],
  };
}

/** `report` and `fleet`: this machine and another, an hour after both reported. */
function statusPreviews(platform: HostPlatform, machine: string): OutputPreview[] {
  const reported = Date.parse(TIME);
  const now = reported + 3_600_000;
  const machineData = (name: string) => ({
    platform,
    arch: architectures[platform],
    profile: "workstation",
    machine_id_configured: true,
    source_mode: "local",
    checkout: "clean",
    branch: "main...origin/main",
    tailscale_name: name,
    binary: "/usr/local/bin/outfitting-manager",
  });
  const serverData = {
    ...machineData("preview-server"),
    platform: "nixos",
    nixos_system: "managed",
    last_switch_at: reported - 86_400_000,
  };
  const backups = (outcome: string) => ({
    profiles: [
      {
        profile: "workstation",
        jobs: [
          {
            job: "documents",
            outcome,
            started_at: reported,
            ...(outcome === "failed"
              ? { error: "rustic exited with status 1" }
              : { accepted_at: reported }),
          },
        ],
      },
    ],
  });
  const section = (data: Schema.Json) => ({
    measured_at: reported,
    received_at: reported,
    schema: 1,
    cli_version: "0.21.0",
    data,
  });
  return [
    sample("report", () =>
      lines(
        ...formatMachineView(
          {
            machine,
            sections: {
              machine: section(machineData("preview")),
              restarts: section(restartSample(platform)),
              backups: section(backups("accepted-changed")),
            },
            cliVersion: "0.21.0",
          },
          reported,
        ),
      ),
    ),
    sample("fleet remove", () =>
      lines(
        removeOutput.plan("preview-server", "41d ago", ["nix", "bun"]),
        removeOutput.removed("preview-server"),
      ),
    ),
    sample("fleet refresh", () =>
      lines(
        ui.heading(refreshingMessage("preview-server", "preview-server")),
        formatFleet(
          {
            machines: [
              {
                machine: "preview-server",
                sections: {
                  machine: section(serverData),
                  restarts: section(restartSample("nixos")),
                  backups: section(backups("failed")),
                },
                comparison_errors: {},
              },
            ],
          },
          reported,
        ),
      ),
    ),
    sample(
      "fleet show",
      (empty) =>
        lines(
          formatFleet(
            {
              machines: empty
                ? []
                : [
                    {
                      machine: "preview-server",
                      sections: {
                        machine: section(serverData),
                        restarts: section(restartSample("nixos")),
                        backups: section(backups("failed")),
                      },
                      comparison_errors: {},
                    },
                    {
                      machine,
                      sections: {
                        machine: section(machineData("preview")),
                        restarts: section(restartSample(platform)),
                        backups: section(backups("accepted-changed")),
                      },
                      comparison_errors: {},
                    },
                  ],
            },
            now,
          ),
        ),
      { empty: true },
    ),
  ];
}

function backupPreviews(platform: HostPlatform): OutputPreview[] {
  const { home } = previewPaths(platform);
  const previews: OutputPreview[] = [];
  const settings = backupSettings(platform);
  const receipt: JobState = {
    version: 1,
    repository: settings.repository,
    hostname: settings.hostname,
    job: "documents",
    startedAt: DateTime.makeUnsafe(TIME),
    finishedAt: DateTime.makeUnsafe("2026-10-26T10:00:42Z"),
    outcome: "accepted-changed",
    acceptedAt: DateTime.makeUnsafe("2026-10-26T10:00:42Z"),
    current: { id: HASH, tree: "b".repeat(64), files: 2431, bytes: 187_654_321 },
    knownIds: [HASH],
  };
  const snapshot: SnapshotMetadata = {
    id: HASH,
    tree: "b".repeat(64),
    hostname: settings.hostname,
    paths: [`${home}/Documents`],
    tags: ["documents"],
    time: DateTime.makeUnsafe(TIME),
    summary: { total_files_processed: 2431, total_bytes_processed: 187_654_321 },
  };
  const candidate = { id: "d".repeat(64), tree: "e".repeat(64), files: 812, bytes: 51_234_567 };
  const now = Date.parse("2026-10-26T12:00:00Z");
  const command = "outfitting-manager backups --profile personal";
  const states: JobState[] = [
    receipt,
    { ...receipt, job: "notes", outcome: "accepted-unchanged" },
    {
      ...receipt,
      job: "photos",
      outcome: "review-required",
      error:
        "File count or logical bytes fell by more than 50%. Inspect the candidate before accepting it.",
      candidate,
    },
    { ...receipt, job: "projects", outcome: "failed", error: "rustic exited with status 1" },
  ];
  // A run never ends as rejected, so only `backups status` shows it.
  const receipts: JobState[] = [...states, { ...receipt, job: "music", outcome: "rejected" }];
  const ran = formatRun(states, command, now);
  previews.push(
    sample(
      "backups run",
      (empty) =>
        lines(
          empty
            ? formatNothingRan([{ job: "documents", state: receipt, skipped: true }], now)
            : ran,
        ),
      { empty: true },
    ),
    sample(
      "backups run-due",
      (empty) =>
        lines(
          empty
            ? formatNothingRan([{ job: "documents", state: receipt, skipped: false }], now)
            : ran,
        ),
      { empty: true },
    ),
    sample(
      "backups status",
      (empty) =>
        lines(
          formatStatus(
            receipts.map(({ job }) => job),
            empty ? [] : receipts,
            command,
            now,
          ),
        ),
      { empty: true },
    ),
    sample("backups accept", () => lines(formatAccepted({ ...receipt, current: candidate }))),
    sample("backups reject", () => lines(formatRejected(receipt, now))),
    sample("backups doctor", () =>
      json({
        platform: platform === "macos" ? "darwin" : platform === "windows" ? "win32" : "linux",
        bun: "1.4.4",
        hostname: settings.hostname,
        intervalHours: settings.intervalHours,
        repository: settings.profile.repository,
        jobs: settings.jobs,
        jobPolicies: settings.jobPolicies,
        retentionDefaults: settings.profile.forget,
        sources: settings.sources,
        stateDirectory: settings.stateDirectory,
        logDirectory: settings.logDirectory,
        logFile: settings.logFile,
        credentials: settings.credentials,
        scheduleLabel: settings.scheduleLabel,
        alert: settings.alert,
        checkedAt: TIME,
        accessVerified: false,
        note: "Only Rustic traverses sources. Verify native credentials and source access through the real scheduled executable before cutover.",
      }),
    ),
    sample(
      "backups snapshots",
      (empty) =>
        lines(
          formatSnapshots(
            empty ? [] : [snapshot],
            { job: undefined, hostname: settings.hostname },
            now,
          ),
        ),
      { empty: true },
    ),
    sample("backups check", (_empty, delay) =>
      Effect.gen(function* () {
        yield* lines("Checking repository metadata; this may take a while...");
        yield* activity("Checking repository metadata", delay);
        yield* lines(
          "Repository metadata check passed (42s). Use --read-data to verify file packs.",
        );
      }),
    ),
    sample("backups restore", () =>
      lines(formatRestored("documents", snapshot, `${home}/Recovered Documents`, now)),
    ),
    sample(
      "backups maintenance",
      (empty) =>
        lines(
          formatMaintenance(
            { removed: empty ? [] : [snapshot], unrecorded: 0 },
            {
              applied: false,
              command,
              hostname: settings.hostname,
            },
            now,
          ),
        ),
      { empty: true },
    ),
    sample(
      "backups secrets set",
      () => lines("Stored repository-password in the native credential store."),
      { input: "auth" },
    ),
    sample("backups secrets check", () =>
      lines(
        ...secretNames.filter((name) => name !== "alert-token").map((name) => `${name}: available`),
      ),
    ),
    sample("backups schedule", () =>
      Console.log(
        platform === "windows"
          ? formatScheduledTask(
              `${home}/bin/outfitting-manager.exe`,
              String.raw`C:\Program Files\PowerShell\7\pwsh.exe`,
              `${home}/AppData/Local/rustic-backup/run-hidden.js`,
              settings,
            )
          : platform === "linux"
            ? formatSystemdUnits(`${home}/bin/outfitting-manager`, settings)
            : formatLaunchAgent(`${home}/bin/outfitting-manager`, settings),
      ),
    ),
  );
  return previews;
}
