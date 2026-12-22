import { confirm, secret, text } from "@jfalava/ui-effect-cli/prompt";
import { ProgramStatus } from "@jfalava/ui-effect-cli/status";
import { Console, Effect, identity, Match, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { outputPreviews, restartSample } from "@/debug/output";
import type { OutputPreview } from "@/debug/output";
import { CliFailure } from "@/errors";
import { checkNixosHost } from "@/platform";
import type { HostPlatform } from "@/platform";
import { restartsAfterRun } from "@/report/restarts";
import { ui } from "@/ui";

type PreviewState = "success" | "empty" | "error" | "blocked" | "cancelled";
/** The commands that check for programs to restart when they finish. */
const RESTART_PREVIEWS = new Set(["update", "apply", "nix switch", "self-update"]);

const waitForSampleInput = Effect.fn(function* (preview: OutputPreview) {
  if (!preview.input) {
    return yield* new CliFailure({ message: `${preview.path} has no input-waiting preview.` });
  }
  const label = {
    auth: "Sample credential required",
    permission: "Approve sample plan",
    question: "Sample answer required",
  }[preview.input];
  const approved = yield* Match.value(preview.input).pipe(
    Match.when("auth", () =>
      secret("Sample credential (dummy input only; never saved)", { label }).pipe(Effect.as(true)),
    ),
    Match.when("permission", () =>
      confirm("Approve this sample plan? Nothing will be changed.", { label }),
    ),
    Match.when("question", () =>
      text("Sample answer (discarded)", { default: "workstation", label }).pipe(Effect.as(true)),
    ),
    Match.exhaustive,
    Effect.catchTag("PromptUnavailableError", () =>
      Effect.fail(
        new CliFailure({
          message:
            "Blocked previews require an interactive terminal. Use dummy input only; answers are discarded.",
        }),
      ),
    ),
  );
  if (!approved) {
    const session = yield* ProgramStatus;
    session.cancel();
  }
  yield* Console.log(ui.muted("Sample input discarded. No operation was run."));
});

const renderPreview = Effect.fn(function* (
  preview: OutputPreview,
  platform: HostPlatform,
  state: PreviewState,
  delay: number,
) {
  yield* Console.error(ui.heading(`\nPreview: ${preview.path} · ${platform} · ${state}`));
  yield* Console.error(
    ui.muted("Fixed sample data. No packages, files, credentials, or services are changed."),
  );
  const session = yield* ProgramStatus;
  session.phase(`Preview ${preview.path}`);
  if (state === "error") {
    yield* Effect.sleep(delay);
    return yield* new CliFailure({
      message: `Simulated ${preview.path} failure.\nSample diagnostic: the requested operation could not finish.\nNo real operation was attempted.`,
    });
  }
  if (state === "cancelled") {
    session.cancel();
    return yield* Console.log(ui.muted("Preview cancelled. No operation was run."));
  }
  if (state === "blocked") {
    return yield* waitForSampleInput(preview);
  }
  yield* Effect.sleep(delay);
  yield* preview.render(state === "empty", delay);
});

/** `--restarts` ends one successful update, apply, nix switch or upgrade preview. */
const checkRestarts = Effect.fn(function* (
  restarts: boolean,
  state: PreviewState,
  previews: OutputPreview[],
) {
  const [preview, ...others] = previews;
  if (
    restarts &&
    (state !== "success" ||
      others.length > 0 ||
      preview === undefined ||
      !RESTART_PREVIEWS.has(preview.path))
  ) {
    return yield* new CliFailure({
      message: `--restarts previews one of: ${[...RESTART_PREVIEWS].join(", ")}, with --state success.`,
    });
  }
});

const listPreviews = Effect.fn(function* (platform: HostPlatform, previews: OutputPreview[]) {
  yield* Console.log(ui.heading(`Output previews (${platform})`));
  for (const preview of previews) {
    yield* Console.log(
      `  ${preview.path.padEnd(36)} success${preview.empty ? ", empty" : ""}, error${preview.input ? ", blocked" : ""}, cancelled`,
    );
  }
  yield* Console.log(
    "\nUse debug output <command path> or debug output all.\nBlocked previews ask for disposable input; nothing is saved.",
  );
});

/** Read-only report of the NixOS host guard; the one debug command that inspects the host. */
const nixosHostCommand = Command.make("host", {}, () =>
  Effect.gen(function* () {
    const checks = checkNixosHost();
    for (const check of checks) {
      yield* Console.log(
        check.ok
          ? ui.success(`${check.name}: ${check.detail}`)
          : ui.error(`${check.name}: ${check.detail}`),
      );
    }
    if (checks.some((check) => !check.ok)) {
      return yield* new CliFailure({ message: "The NixOS host guard would refuse to run." });
    }
  }),
).pipe(Command.withDescription("Report the NixOS host checks (os-release, nix-ld, libraries)."));

/** All effects below render fixed data or wait for disposable input. No real handlers run. */
export const makeDebugCommand = (hostPlatform: HostPlatform) =>
  Command.make("debug").pipe(
    Command.withDescription(
      `Preview CLI output and terminal status without running real operations${hostPlatform === "nixos" ? ", or check this NixOS host" : ""}.`,
    ),
    Command.withSubcommands([
      Command.make(
        "output",
        {
          command: Argument.String("command").pipe(Argument.variadic()),
          platform: Flag.Literals("platform", ["macos", "linux", "nixos", "windows"]).pipe(
            Flag.withDefault(hostPlatform),
            Flag.withDescription("Choose sample data for any platform, without changing the host."),
          ),
          state: Flag.Literals("state", ["success", "empty", "error", "blocked", "cancelled"]).pipe(
            Flag.withDefault("success"),
            Flag.withDescription(
              "Output/status state to preview; use --list for supported states.",
            ),
          ),
          delay: Flag.Int("delay-ms").pipe(
            Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 60_000 }))),
            Flag.withDefault(500),
            Flag.withDescription(
              "Pause per sample operation (0–60000 ms); zero for automated checks.",
            ),
          ),
          restarts: Flag.Boolean("restarts").pipe(
            Flag.withDefault(false),
            Flag.withDescription(
              "End update, apply, nix switch or upgrade with sample programs that need a restart.",
            ),
          ),
          list: Flag.Boolean("list").pipe(
            Flag.withDefault(false),
            Flag.withDescription("List available command previews and states."),
          ),
        },
        ({ command, platform, state, delay, restarts, list }) =>
          Effect.gen(function* () {
            const selector = command.join(" ").trim().replaceAll(/\s+/g, " ");
            const path = selector === "upgrade" ? "self-update" : selector;
            const previews = outputPreviews(platform).filter(
              (preview) =>
                !path ||
                path === "all" ||
                preview.path === path ||
                preview.path.startsWith(`${path} `),
            );
            if (previews.length === 0) {
              return yield* new CliFailure({
                message: `No ${platform} output preview for \`${selector}\`. Run debug output --list.`,
              });
            }
            if (list || !selector) {
              return yield* listPreviews(platform, previews);
            }
            if (state !== "success" && state !== "empty" && previews.length !== 1) {
              return yield* new CliFailure({
                message: `Select one command to preview --state ${state}.`,
              });
            }
            if (state === "empty" && previews.some((preview) => !preview.empty)) {
              return yield* new CliFailure({
                message: `No empty preview for: ${previews
                  .filter((preview) => !preview.empty)
                  .map((preview) => preview.path)
                  .join(", ")}. Run debug output --list.`,
              });
            }
            yield* checkRestarts(restarts, state, previews);
            const ending = restarts
              ? restartsAfterRun(() => Promise.resolve(restartSample(platform)))
              : identity;
            for (const preview of previews) {
              yield* renderPreview(preview, platform, state, delay).pipe(ending);
            }
          }),
      ).pipe(
        Command.withDescription(
          "Render one command, a family, or all commands from safe fixtures; omit the path to list them.",
        ),
      ),
      ...(hostPlatform === "nixos" ? [nixosHostCommand] : []),
    ]),
  );
