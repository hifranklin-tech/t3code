import { isAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";

/** Senders who have written in one thread, in the order they first wrote. */
export type ThreadSenders = ReadonlyArray<string>;

export interface NamedMessage {
  readonly senders: ThreadSenders;
  readonly text: string;
}

// Mirrors the private LEADING_COMMAND in packages/contracts/src/orchestrationV2.ts: providers parse these from the start.
const LEADING_COMMAND = /^\s*(?:\/|\p{Sc}[a-zA-Z0-9:_-]*[a-zA-Z])/u;

const LINE_BREAK = /[\n\v\f\r\u0085\u2028\u2029]/u;

/**
 * Names a message once a second sender has written in the thread: `Name:`, a blank line, then the text.
 * Commands, `$skill` mentions and attachment-only prompts keep their text but still record the sender.
 * A known sender's name already on the text is replaced, so the name always comes from the session.
 */
export function nameMessage(input: {
  readonly senders: ThreadSenders;
  readonly sender: string;
  readonly text: string;
}): NamedMessage {
  const senders = input.senders.includes(input.sender)
    ? input.senders
    : [...input.senders, input.sender];
  if (senders.length < 2) return { senders, text: input.text };
  // A recalled or copied message keeps its old name; the sending session's name replaces it.
  const named = senders.find((known) => input.text.startsWith(`${known}:\n\n`));
  const body = named === undefined ? input.text : input.text.slice(`${named}:\n\n`.length);
  const keepsText = LEADING_COMMAND.test(body) || isAttachmentOnlyBootstrapPrompt(body);
  return { senders, text: keepsText ? input.text : `${input.sender}:\n\n${body}` };
}

/** A name must fit on one line so the prefix stays one line. */
export function isValidSenderName(name: string): boolean {
  return name.trim().length > 0 && !LINE_BREAK.test(name);
}
