import type { AuthClientMetadata, AuthClientSession } from "@t3tools/contracts/auth";
import { AuthSessionId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { isValidSenderName, nameMessage, type ThreadSenders } from "./senderRule.ts";

export class SenderNamesError extends Schema.TaggedError<SenderNamesError>()("SenderNamesError", {
  operation: Schema.Literals(["read", "write"]),
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not ${this.operation} ${this.path}.`;
  }
}

interface LaunchWithMessage {
  readonly threadId?: ThreadId | undefined;
  readonly initialMessage?: { readonly text: string } | undefined;
}

/**
 * Names the messages people send into shared threads. Holds a per-thread lock from naming
 * until `dispatch` returns, so concurrent sends are named in the order they are accepted.
 */
export class SenderNames extends Context.Service<
  SenderNames,
  {
    readonly dispatchNamed: <A, E, R>(
      command: OrchestrationV2ServerCommand,
      sessionId: AuthSessionId,
      dispatch: (command: OrchestrationV2ServerCommand) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    readonly launchNamed: <I extends LaunchWithMessage, A, E, R>(
      input: I,
      sessionId: AuthSessionId,
      launch: (input: I) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
  }
>()("t3/multiplayer/SenderNames") {}

const SENDER_NAMES_FILE = "sender-names.json";
const THREAD_SENDERS_FILE = "thread-senders.json";

const decodeSenderNamesFile = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(AuthSessionId, Schema.String)),
);
const decodeThreadSendersFile = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Array(Schema.String))),
);

const toJson = (entries: Iterable<readonly [string, unknown]>) =>
  `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`;

/** A missing file reads as empty; an unreadable or malformed one fails. */
const readJsonFile = <A>(
  filePath: string,
  decode: (text: string) => Effect.Effect<A, Schema.SchemaError>,
  empty: A,
) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(filePath)).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
    Effect.flatMap((text) => (text === undefined ? Effect.succeed(empty) : decode(text))),
    Effect.mapError((cause) => new SenderNamesError({ operation: "read", path: filePath, cause })),
  );

/**
 * The name on a session's messages: its `t3 names rename` name, else its session label.
 * A name that would break the one-line prefix falls back to the next.
 */
export const sessionSenderName = (
  names: ReadonlyMap<AuthSessionId, string>,
  sessionId: AuthSessionId,
  client: AuthClientMetadata | undefined,
): string => {
  const renamed = names.get(sessionId);
  if (renamed !== undefined && isValidSenderName(renamed)) return renamed;
  const label = EnvironmentAuth.clientSessionLabel(client);
  return isValidSenderName(label) ? label : EnvironmentAuth.clientSessionLabel(undefined);
};

/** Names set with `t3 names rename`, keyed by session id. Written by the CLI, read by the server on every send. */
export const readNames = Effect.fn("SenderNames.readNames")(function* (stateDir: string) {
  const path = yield* Path.Path;
  const names = yield* readJsonFile(
    path.join(stateDir, SENDER_NAMES_FILE),
    decodeSenderNamesFile,
    {},
  );
  return new Map(Record.toEntries(names));
});

export const writeName = Effect.fn("SenderNames.writeName")(function* (
  stateDir: string,
  sessionId: AuthSessionId,
  name: string,
) {
  const path = yield* Path.Path;
  const names = new Map(yield* readNames(stateDir));
  names.set(sessionId, name);
  const filePath = path.join(stateDir, SENDER_NAMES_FILE);
  yield* writeFileStringAtomically({ filePath, contents: toJson(names) }).pipe(
    Effect.mapError((cause) => new SenderNamesError({ operation: "write", path: filePath, cause })),
  );
});

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const threadLocks = yield* KeyedLock.make<ThreadId>();
  const threadSendersWrites = yield* Semaphore.make(1);
  const threadSendersPath = path.join(config.stateDir, THREAD_SENDERS_FILE);
  const provideFiles = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  // An unreadable file starts empty rather than stopping the server, and is never overwritten.
  const saved = yield* provideFiles(
    readJsonFile(threadSendersPath, decodeThreadSendersFile, {}),
  ).pipe(
    Effect.tapError((error) => Effect.logWarning(error.message, error.cause)),
    Effect.option,
  );
  const canSave = saved._tag === "Some";
  const threadSenders = new Map<string, ThreadSenders>(
    Object.entries(saved._tag === "Some" ? saved.value : {}),
  );

  const senderName = Effect.fn("SenderNames.senderName")(function* (sessionId: AuthSessionId) {
    const names = yield* provideFiles(readNames(config.stateDir)).pipe(
      Effect.tapError((error) => Effect.logWarning(error.message, error.cause)),
      Effect.orElseSucceed((): ReadonlyMap<AuthSessionId, string> => new Map()),
    );
    const sessions = yield* auth
      .listSessions()
      .pipe(Effect.orElseSucceed((): ReadonlyArray<AuthClientSession> => []));
    return sessionSenderName(
      names,
      sessionId,
      sessions.find((session) => session.sessionId === sessionId)?.client,
    );
  });

  // Set while the file is behind memory, so a failed save is retried on the next send.
  let unsaved = false;
  const persistThreadSenders = Effect.fn("SenderNames.persistThreadSenders")(
    function* () {
      if (!canSave) return;
      yield* provideFiles(
        writeFileStringAtomically({ filePath: threadSendersPath, contents: toJson(threadSenders) }),
      );
      unsaved = false;
    },
    threadSendersWrites.withPermit,
    Effect.catch((cause) => {
      unsaved = true;
      return Effect.logWarning(`Could not save ${threadSendersPath}.`, cause);
    }),
  );

  /** Records the sender however `send` ends: a failed dispatch may still have saved the message. */
  const sendNamed = <A, E, R>(
    threadId: ThreadId,
    sessionId: AuthSessionId,
    text: string,
    send: (text: string) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    threadLocks.withLock(
      threadId,
      Effect.gen(function* () {
        const known = threadSenders.get(threadId) ?? [];
        const named = nameMessage({ senders: known, sender: yield* senderName(sessionId), text });
        return yield* send(named.text).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              if (named.senders !== known) threadSenders.set(threadId, named.senders);
              return named.senders !== known || unsaved ? persistThreadSenders() : Effect.void;
            }),
          ),
        );
      }),
    );

  const dispatchNamed = Effect.fn("SenderNames.dispatchNamed")(function* <A, E, R>(
    command: OrchestrationV2ServerCommand,
    sessionId: AuthSessionId,
    dispatch: (command: OrchestrationV2ServerCommand) => Effect.Effect<A, E, R>,
  ) {
    if (command.type !== "message.dispatch" || command.guestMessageId !== undefined) {
      return yield* dispatch(command);
    }
    return yield* sendNamed(command.threadId, sessionId, command.text, (text) =>
      dispatch({ ...command, text }),
    );
  });
  const launchNamed = Effect.fn("SenderNames.launchNamed")(function* <
    I extends LaunchWithMessage,
    A,
    E,
    R,
  >(input: I, sessionId: AuthSessionId, launch: (input: I) => Effect.Effect<A, E, R>) {
    const message = input.initialMessage;
    // Clients send the thread id; a launch without one starts a thread no one else has written in.
    if (message === undefined || input.threadId === undefined) return yield* launch(input);
    return yield* sendNamed(input.threadId, sessionId, message.text, (text) =>
      launch({ ...input, initialMessage: { ...message, text } }),
    );
  });

  return SenderNames.of({ dispatchNamed, launchNamed });
});

export const layer: Layer.Layer<
  SenderNames,
  never,
  ServerConfig.ServerConfig | EnvironmentAuth.EnvironmentAuth | FileSystem.FileSystem | Path.Path
> = Layer.effect(SenderNames, make);

/**
 * Names what one connection's session sends: its thread dispatches and launches go through
 * SenderNames. ws.ts provides this per connection, so the fork touches two lines there.
 */
export const layerConnection = (session: { readonly sessionId: AuthSessionId }) =>
  Layer.mergeAll(
    Layer.effect(
      ThreadManagementService.ThreadManagementService,
      Effect.gen(function* () {
        const names = yield* SenderNames;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        return ThreadManagementService.ThreadManagementService.of({
          ...threads,
          dispatch: Effect.fn("SenderNames.connectionDispatch")((command) =>
            names.dispatchNamed(command, session.sessionId, threads.dispatch),
          ),
        });
      }),
    ),
    Layer.effect(
      ThreadLaunchService.ThreadLaunchService,
      Effect.gen(function* () {
        const names = yield* SenderNames;
        const launches = yield* ThreadLaunchService.ThreadLaunchService;
        return ThreadLaunchService.ThreadLaunchService.of({
          ...launches,
          launch: Effect.fn("SenderNames.connectionLaunch")((input) =>
            names.launchNamed(input, session.sessionId, launches.launch),
          ),
        });
      }),
    ),
  );
