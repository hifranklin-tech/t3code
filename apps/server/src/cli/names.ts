import type { AuthClientSession } from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { isValidSenderName } from "../multiplayer/senderRule.ts";
import { readNames, sessionSenderName, writeName } from "../multiplayer/SenderNames.ts";
import { authLocationFlags, type CliAuthLocationFlags, resolveCliAuthConfig } from "./config.ts";

/** Runs with the T3 home's active sessions and its state directory, where the names file lives. */
const withSessions = Effect.fn("names.withSessions")(function* <A, E, R>(
  flags: CliAuthLocationFlags,
  run: (sessions: ReadonlyArray<AuthClientSession>, stateDir: string) => Effect.Effect<A, E, R>,
) {
  const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel);
  return yield* EnvironmentAuth.EnvironmentAuth.pipe(
    Effect.flatMap((auth) => auth.listSessions()),
    Effect.flatMap((sessions) => run(sessions, config.stateDir)),
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provideMerge(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, config.logLevel)),
      ),
    ),
  );
});

const renameCommand = Command.make("rename", {
  ...authLocationFlags,
  sessionId: Argument.String("session-id").pipe(
    Argument.withDescription("Session id from `t3 names list`."),
    Argument.withSchema(AuthSessionId),
  ),
  name: Argument.String("name").pipe(
    Argument.withDescription("Name shown on this session's messages in shared threads."),
  ),
}).pipe(
  Command.withDescription("Set the name shown on a session's messages in shared threads."),
  Command.withHandler(
    Effect.fn("cli.names.rename")(function* (flags) {
      const name = flags.name.trim();
      if (!isValidSenderName(flags.name)) {
        return yield* new CliError.UserError({
          cause: flags.name,
          userMessage: "A name must be one line of text.",
        });
      }
      yield* withSessions(flags, (sessions, stateDir) =>
        Effect.gen(function* () {
          if (!sessions.some((session) => session.sessionId === flags.sessionId)) {
            return yield* new CliError.UserError({
              cause: flags.sessionId,
              userMessage: `No active session found for ${flags.sessionId}. See \`t3 names list\`.`,
            });
          }
          yield* writeName(stateDir, flags.sessionId, name);
          yield* Console.log(`Messages from ${flags.sessionId} are now named ${name}.\n`);
        }),
      );
    }),
  ),
);

const listCommand = Command.make("list", { ...authLocationFlags }).pipe(
  Command.withDescription("List sessions with the name shown on their messages."),
  Command.withHandler((flags) =>
    withSessions(flags, (sessions, stateDir) =>
      readNames(stateDir).pipe(
        Effect.flatMap((names) =>
          Console.log(
            sessions.length === 0
              ? "No active sessions.\n"
              : `${sessions
                  .map(
                    (session) =>
                      `${session.sessionId}  ${sessionSenderName(names, session.sessionId, session.client)}${
                        names.has(session.sessionId) ? "" : " (session label)"
                      }`,
                  )
                  .join("\n")}\n`,
          ),
        ),
      ),
    ),
  ),
);

export const namesCommand = Command.make("names").pipe(
  Command.withDescription("Manage the names shown on messages in shared threads."),
  Command.withSubcommands([renameCommand, listCommand]),
);
