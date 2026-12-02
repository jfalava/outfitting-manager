import { confirm } from "@jfalava/ui-effect-cli/prompt";
import { Console, Effect } from "effect";
import type { Prompt } from "effect/cli";

import { tryPromise } from "@/effect";
import { CliFailure } from "@/errors";
import type { FontFace } from "@/fonts/names";
import type { FaceChange, PlannedFace } from "@/fonts/plan";
import { baseUrl } from "@/sync/keychain";
import { ui } from "@/ui";

const CHANGE_LABEL = {
  added: "added",
  replaced: "replaced",
  removed: "removed",
  unchanged: "unchanged",
} as const satisfies Record<FaceChange, string>;

function changeColor(change: FaceChange, label: string): string {
  if (change === "added") {
    return ui.colors.green(label);
  }
  if (change === "replaced") {
    return ui.colors.yellow(label);
  }
  if (change === "removed") {
    return ui.colors.red(label);
  }
  return ui.colors.dim(label);
}

export function printFaceTable(faces: ReadonlyArray<PlannedFace>): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (faces.length === 0) {
      yield* Console.log(ui.muted("No private font faces."));
      return;
    }
    yield* Console.log(
      `${ui.heading("CHANGE".padEnd(11))} ${ui.heading("FAMILY".padEnd(24))} ${ui.heading("STYLE".padEnd(18))} ${ui.heading("POSTSCRIPT".padEnd(28))} ${ui.heading("PATH")}`,
    );
    for (const face of faces) {
      yield* Console.log(
        `${changeColor(face.change, CHANGE_LABEL[face.change].padEnd(11))} ${face.family.padEnd(24)} ${face.style.padEnd(18)} ${face.postscriptName.padEnd(28)} ${face.path}`,
      );
    }
  });
}

export function printInventoryFaces(faces: ReadonlyArray<FontFace>): Effect.Effect<void> {
  return printFaceTable(faces.map((face) => ({ ...face, change: "unchanged" })));
}

export function printFontTarget(bucket: string) {
  return Effect.gen(function* () {
    const workerUrl = yield* tryPromise(baseUrl);
    yield* Console.log(`Font bucket: ${ui.key(bucket)}\nInventory API: ${ui.key(workerUrl)}`);
  });
}

export function confirmPlan(
  yes: boolean,
  message: string,
): Effect.Effect<boolean, CliFailure, Prompt.Environment> {
  if (yes) {
    return Effect.succeed(true);
  }
  return confirm(message).pipe(
    Effect.catchTags({
      PromptUnavailableError: () =>
        Effect.fail(
          new CliFailure({ message: `${message} Pass --yes to confirm without a terminal.` }),
        ),
      QuitError: Effect.die,
    }),
  );
}
