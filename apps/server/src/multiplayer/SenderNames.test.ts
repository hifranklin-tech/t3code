import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthSessionId,
  CommandId,
  GuestMessageId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as SenderNames from "./SenderNames.ts";

const THREAD = ThreadId.make("thread-shared");

const layerAuth = (baseDir: string | { readonly prefix: string }) =>
  EnvironmentAuth.layerRuntime.pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
  );

const layer = (baseDir: string) => SenderNames.layer.pipe(Layer.provideMerge(layerAuth(baseDir)));

/** A session labelled like a client that paired from a device. */
const issue = (label: string) =>
  EnvironmentAuth.EnvironmentAuth.use((auth) => auth.issueSession({ label })).pipe(
    Effect.map((session) => session.sessionId),
  );

/** Finds no files and refuses writes, without waiting on the disk. */
const layerReadOnlyFileSystem = FileSystem.layerNoop({
  makeDirectory: (path) =>
    Effect.fail(
      PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "makeDirectory",
        pathOrDescriptor: path,
      }),
    ),
});

const message = (
  text: string,
  options: { readonly threadId?: ThreadId; readonly guest?: boolean } = {},
): OrchestrationV2Command => ({
  type: "message.dispatch",
  commandId: CommandId.make(`command:${text}`),
  threadId: options.threadId ?? THREAD,
  messageId: MessageId.make(`message:${text}`),
  text,
  attachments: [],
  dispatchMode: { type: "start_immediately" },
  createdBy: "user",
  creationSource: "web",
  ...(options.guest ? { guestMessageId: GuestMessageId.make("guest-message") } : {}),
});

const launch = (text: string): OrchestrationV2ThreadLaunchInput => ({
  commandId: CommandId.make(`command:${text}`),
  threadId: THREAD,
  projectId: ProjectId.make("project"),
  title: "Release",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  workspaceStrategy: { type: "root" },
  initialMessage: { text, attachments: [] },
});

/** Dispatches like the server would and returns the text that reached it. */
const send = (sessionId: AuthSessionId, command: OrchestrationV2Command) =>
  SenderNames.SenderNames.use((names) =>
    names.dispatchNamed(command, sessionId, (named) =>
      Effect.succeed("text" in named ? named.text : undefined),
    ),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))((it) => {
  it.effect(
    "names a thread's messages once a second person writes, with each sender's current name",
    () =>
      Effect.gen(function* () {
        const baseDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
          prefix: "t3-sender-names-",
        });

        const ANN = yield* Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const ANN = yield* issue("Ann's Mac");
          const BEA = yield* issue("Bea's Phone");
          const launched = yield* SenderNames.SenderNames.use((names) =>
            names.launchNamed(launch("Plan the release"), ANN, (input) =>
              Effect.succeed(input.initialMessage?.text),
            ),
          );
          assert.strictEqual(launched, "Plan the release");
          assert.strictEqual(yield* send(ANN, message("And tag it")), "And tag it");
          assert.strictEqual(
            yield* send(BEA, message("Ship Friday?")),
            "Bea's Phone:\n\nShip Friday?",
          );
          assert.strictEqual(yield* send(ANN, message("Yes")), "Ann's Mac:\n\nYes");

          yield* SenderNames.writeName(stateDir, BEA, "Bea");
          assert.strictEqual(yield* send(BEA, message("Tagged")), "Bea:\n\nTagged");

          // The guest's own text is sent, and an edit keeps the name its queued text already has.
          assert.strictEqual(yield* send(BEA, message("", { guest: true })), "");
          const edit: OrchestrationV2Command = {
            type: "queued-run.edit",
            commandId: CommandId.make("command-edit"),
            threadId: THREAD,
            runId: RunId.make("run-queued"),
            text: "Bea:\n\nTagged v2",
          };
          assert.strictEqual(yield* send(BEA, edit), "Bea:\n\nTagged v2");
          return ANN;
        }).pipe(Effect.provide(layer(baseDir)));

        // A restarted server still knows two people wrote in the thread.
        assert.strictEqual(
          yield* send(ANN, message("Released")).pipe(Effect.provide(layer(baseDir))),
          "Ann's Mac:\n\nReleased",
        );
      }),
  );

  // Root ignores directory permissions, so the save never fails there.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
    "saves the thread's senders on a later send after a failed save",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sender-names-retry-" });
        const threadId = ThreadId.make("thread-retry");
        const BEA = yield* Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const ANN = yield* issue("Ann's Mac");
          const BEA = yield* issue("Bea's Phone");
          yield* fs.chmod(stateDir, 0o500);
          yield* send(ANN, message("A", { threadId }));
          yield* send(BEA, message("B", { threadId }));
          yield* fs.chmod(stateDir, 0o700);
          yield* send(ANN, message("C", { threadId }));
          return BEA;
        }).pipe(Effect.provide(layer(baseDir)));

        assert.strictEqual(
          yield* send(BEA, message("D", { threadId })).pipe(Effect.provide(layer(baseDir))),
          "Bea's Phone:\n\nD",
        );
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
    "leaves an unreadable senders file as it was",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-sender-names-unreadable-",
        });
        const saved = '{"thread-old":["Ann","Bea"]}';
        yield* Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const file = `${stateDir}/thread-senders.json`;
          yield* fs.makeDirectory(stateDir, { recursive: true });
          yield* fs.writeFileString(file, saved);
          yield* fs.chmod(file, 0o000);
          yield* Effect.flatMap(issue("Ann's Mac"), (ann) => send(ann, message("Hi"))).pipe(
            Effect.provide(layer(baseDir)),
          );
          yield* fs.chmod(file, 0o600);
          assert.strictEqual(yield* fs.readFileString(file), saved);
        }).pipe(Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)));
      }),
  );

  it.effect("records the sender of a message whose dispatch failed, since it may be saved", () =>
    Effect.gen(function* () {
      const baseDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "t3-sender-names-refused-",
      });
      const threadId = ThreadId.make("thread-refused");
      yield* Effect.gen(function* () {
        const names = yield* SenderNames.SenderNames;
        const ANN = yield* issue("Ann's Mac");
        const BEA = yield* issue("Bea's Phone");
        const refused = yield* names
          .dispatchNamed(message("First", { threadId }), BEA, () => Effect.fail("refused"))
          .pipe(Effect.flip);
        assert.strictEqual(refused, "refused");
        assert.strictEqual(yield* send(ANN, message("Hello", { threadId })), "Ann's Mac:\n\nHello");
      }).pipe(Effect.provide(layer(baseDir)));
    }),
  );

  it.effect("names a second person's message sent while the first person's is dispatching", () =>
    Effect.gen(function* () {
      const names = yield* SenderNames.SenderNames;
      const ANN = yield* issue("Ann's Mac");
      const BEA = yield* issue("Bea's Phone");
      const annDispatching = yield* Deferred.make<void>();
      const annAccepted = yield* Deferred.make<void>();
      // Starting immediately, each send runs until it waits; its file system never makes it wait.
      const ann = yield* names
        .dispatchNamed(message("Plan the release"), ANN, (named) =>
          Deferred.succeed(annDispatching, undefined).pipe(
            Effect.andThen(Deferred.await(annAccepted)),
            Effect.as("text" in named ? named.text : undefined),
          ),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(annDispatching);
      const bea = yield* send(BEA, message("Ship Friday?")).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(annAccepted, undefined);

      assert.strictEqual(yield* Fiber.join(ann), "Plan the release");
      assert.strictEqual(yield* Fiber.join(bea), "Bea's Phone:\n\nShip Friday?");
    }).pipe(
      Effect.provide(
        SenderNames.layer.pipe(
          Layer.provide(layerReadOnlyFileSystem),
          Layer.provideMerge(layerAuth({ prefix: "t3-sender-names-lock-" })),
        ),
      ),
    ),
  );
});
