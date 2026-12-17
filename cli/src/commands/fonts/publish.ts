import { withActivity } from "@jfalava/ui-effect-cli/progress";
import { Console, Effect } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { tryPromise } from "@/effect";
import { printFontTarget } from "@/fonts/display";
import { collectIncomingFonts, describeFiles, planPublish } from "@/fonts/plan";
import { applyFontPlan } from "@/fonts/publish";
import { createR2ObjectStore, loadRemoteArchiveState } from "@/fonts/r2";
import { ui } from "@/ui";

export const publishCommand = Command.make(
  "publish",
  {
    paths: Argument.Path("path", { pathType: "either", mustExist: true }).pipe(
      Argument.variadic({ min: 1 }),
      Argument.withDescription(
        "OpenType font files, or folders of them, to merge into the remote archive.",
      ),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Print the planned face table without writing R2 or lockfiles."),
    ),
    yes: Flag.Boolean("yes").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Skip the confirmation prompt."),
    ),
    replace: Flag.Boolean("replace").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Let --yes replace existing faces; without --yes the prompt asks."),
    ),
    keepNames: Flag.Boolean("keep-names").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Sanitize source filenames instead of OpenType family/style paths."),
    ),
    allowSystemNames: Flag.Boolean("allow-system-names").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Allow reserved system families such as Helvetica or Arial."),
    ),
  },
  ({ paths, dryRun, yes, replace, keepNames, allowSystemNames }) =>
    Effect.gen(function* () {
      const folder = yield* withActivity(
        paths.length === 1 ? `Reading fonts in ${paths[0]}` : `Reading ${paths.length} paths`,
        tryPromise(() => collectIncomingFonts(paths)),
      );
      const store = yield* createR2ObjectStore();
      yield* printFontTarget(store.bucket);
      const remote = yield* loadRemoteArchiveState(store);
      const plan = planPublish(remote.archive, folder.fonts, { keepNames, allowSystemNames });
      const notes = [
        ...plan.duplicates.map(({ skipped, kept }) => `Skipped ${skipped}: same face as ${kept}.`),
        ...plan.skippedVariables.map(
          ({ skipped, kept }) =>
            `Skipped variable ${skipped}: static ${kept} has its PostScript name.`,
        ),
        ...(folder.skipped.length === 0
          ? []
          : [`Skipped files that are not OpenType fonts: ${describeFiles(folder.skipped)}.`]),
      ];
      if (plan.faces.every((face) => face.change === "unchanged")) {
        for (const note of notes) {
          yield* Console.log(ui.muted(note));
        }
        yield* Console.log(ui.muted("The archive already holds these fonts; nothing to publish."));
        return;
      }
      const replacing = plan.faces.filter((face) => face.change === "replaced").length;
      const faces = replacing === 1 ? "1 existing face" : `${replacing} existing faces`;
      const review =
        replacing === 0
          ? { notes }
          : {
              notes,
              question: `Replace ${faces}, upload the packed archive and rewrite inventory?`,
              yesRefusal: replace
                ? undefined
                : `The plan replaces ${faces}. Pass --replace with --yes to allow it.`,
            };
      yield* applyFontPlan(plan, dryRun, yes, { store, remote, review });
    }),
).pipe(Command.withDescription("Merge local OpenType fonts into the private R2 archive."));
