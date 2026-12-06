import { decodeResponse, isJsonValue, StatusResponse } from "@outfitting/contract";
import { Console, DateTime, Effect } from "effect";
import { Command, Flag } from "effect/cli";

import { loadConfig } from "@/config";
import { tryPromise } from "@/effect";
import { CliFailure } from "@/errors";
import { formatFleet, formatMachineView } from "@/report/display";
import { pushStatus } from "@/report/push";
import { measureSections, SECTIONS } from "@/report/report";
import { requestEffect } from "@/sync/request";
import { ui } from "@/ui";

import packageJson from "../../package.json" with { type: "json" };

const json = (value: unknown) => JSON.stringify(value, null, 2);

const pushMeasured = (sections: Parameters<typeof pushStatus>[0], takeOver: boolean) =>
  Effect.gen(function* () {
    const result = yield* pushStatus(sections, { takeOver });
    if (result.status === "unconfigured") {
      return yield* new CliFailure({
        message:
          "Sync is not configured, so the status was only saved locally. Run 'outfitting-manager sync configure worker' and 'sync configure token'.",
      });
    }
    const { accepted, ignored } = result.response;
    const kept = ignored.length === 0 ? "" : `; the Worker already had newer ${ignored.join(", ")}`;
    return ui.success(
      `Reported ${result.machine}: ${accepted.length === 0 ? "nothing new" : accepted.join(", ")}${kept}.`,
    );
  });

export const reportCommand = Command.make(
  "report",
  {
    push: Flag.Boolean("push").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Send the status to the sync Worker, where `fleet` reads it."),
    ),
    json: Flag.Boolean("json").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Print the measured sections as JSON."),
    ),
    takeOver: Flag.Boolean("take-over").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "With --push, reclaim this machine ID from the machine that holds it, such as after a reinstall.",
      ),
    ),
  },
  Effect.fn("cli.report")(function* ({ push, json: asJson, takeOver }) {
    if (takeOver && !push) {
      return yield* new CliFailure({ message: "--take-over only applies with --push." });
    }
    const { machineId: machine } = yield* tryPromise(() => loadConfig());
    const sections = yield* measureSections(SECTIONS);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    yield* Console.log(
      asJson
        ? json({ machine, sections })
        : formatMachineView({ machine, sections, cliVersion: packageJson.version }, now).join("\n"),
    );
    if (push) {
      const outcome = yield* pushMeasured(sections, takeOver);
      // Keep stdout pure JSON when it is being parsed.
      yield* asJson ? Console.error(outcome) : Console.log(outcome);
    }
  }),
).pipe(
  Command.withDescription(
    "Measure this machine's status: source checkout, NixOS system and backups. --push sends it to the sync Worker.",
  ),
);

/** `GET /status`, decoded. */
const readFleet = Effect.gen(function* () {
  const response = yield* requestEffect(["status"]);
  const raw: unknown = yield* tryPromise(() => response.json());
  const decoded = isJsonValue(raw) ? decodeResponse(StatusResponse, raw, "status") : undefined;
  if (decoded === undefined) {
    return yield* new CliFailure({ message: "Worker returned an invalid status response." });
  }
  return decoded;
});

export const fleetCommand = Command.make(
  "fleet",
  {
    json: Flag.Boolean("json").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Print every machine's status as the Worker returns it, as JSON."),
    ),
  },
  Effect.fn("cli.fleet")(function* ({ json: asJson }) {
    const fleet = yield* readFleet;
    if (asJson) {
      return yield* Console.log(json(fleet));
    }
    yield* Console.log(formatFleet(fleet, DateTime.toEpochMillis(yield* DateTime.now)));
  }),
).pipe(
  Command.withDescription(
    "Show every machine's last reported status from the sync Worker, with how long ago each part was measured.",
  ),
);
