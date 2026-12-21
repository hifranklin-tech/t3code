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
 * The sender's own name already on the text (a recalled message) is not repeated; anyone else's
 * stays as typed under the sender's name, so no words are dropped and the top name is always the session's.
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
  const ownName = `${input.sender}:\n\n`;
  const body = input.text.startsWith(ownName) ? input.text.slice(ownName.length) : input.text;
  // Checked on the text as sent: RPC authorization judged that text, so naming must not turn it into a command.
  const keepsText = LEADING_COMMAND.test(input.text) || isAttachmentOnlyBootstrapPrompt(input.text);
  return { senders, text: keepsText ? input.text : `${input.sender}:\n\n${body}` };
}

/** A name must fit on one line so the prefix stays one line. */
export function isValidSenderName(name: string): boolean {
  return name.trim().length > 0 && !LINE_BREAK.test(name);
}
