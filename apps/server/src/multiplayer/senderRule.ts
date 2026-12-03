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
 * Commands, `$skill` mentions, attachment-only prompts and already-named text keep their text but still record the sender.
 */
export function nameMessage(input: {
  readonly senders: ThreadSenders;
  readonly sender: string;
  readonly text: string;
}): NamedMessage {
  const senders = input.senders.includes(input.sender)
    ? input.senders
    : [...input.senders, input.sender];
  const keepsText =
    senders.length < 2 ||
    LEADING_COMMAND.test(input.text) ||
    isAttachmentOnlyBootstrapPrompt(input.text) ||
    senders.some((known) => input.text.startsWith(`${known}:\n\n`));
  return { senders, text: keepsText ? input.text : `${input.sender}:\n\n${input.text}` };
}

/** A name must fit on one line so the prefix stays one line. */
export function isValidSenderName(name: string): boolean {
  return name.trim().length > 0 && !LINE_BREAK.test(name);
}
