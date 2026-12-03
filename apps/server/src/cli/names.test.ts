import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { CliError, Command } from "effect/cli";
import * as TestConsole from "effect/testing/TestConsole";

import { cli } from "../binCli.ts";

const runCli = (args: ReadonlyArray<string>) => Command.runWith(cli, { version: "0.0.0" })(args);

const lastLine = TestConsole.logLines.pipe(
  Effect.map((lines) => lines.findLast((line): line is string => typeof line === "string") ?? ""),
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, TestConsole.layer))(
  (it) => {
    it.effect("renames a session for its messages in shared threads, on one line only", () =>
      Effect.gen(function* () {
        const baseDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
          prefix: "t3-names-",
        });
        yield* runCli([
          "auth",
          "session",
          "issue",
          "--base-dir",
          baseDir,
          "--label",
          "Bea's Phone",
        ]);
        yield* runCli(["names", "list", "--base-dir", baseDir]);
        const [sessionId = "", label] = (yield* lastLine).trim().split("  ");
        assert.strictEqual(label, "Bea's Phone (session label)");

        const refused = yield* runCli([
          "names",
          "rename",
          sessionId,
          "Bea\nJensen",
          "--base-dir",
          baseDir,
        ]).pipe(Effect.flip);
        assert.instanceOf(refused, CliError.UserError);
        const trailing = yield* runCli([
          "names",
          "rename",
          sessionId,
          "Bea\n",
          "--base-dir",
          baseDir,
        ]).pipe(Effect.flip);
        assert.instanceOf(trailing, CliError.UserError);

        yield* runCli(["names", "rename", sessionId, " Bea ", "--base-dir", baseDir]);
        yield* runCli(["names", "list", "--base-dir", baseDir]);
        assert.strictEqual(yield* lastLine, `${sessionId}  Bea\n`);
      }),
    );
  },
);
