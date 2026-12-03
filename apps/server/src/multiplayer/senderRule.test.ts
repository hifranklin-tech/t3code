import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import { isValidSenderName, nameMessage } from "./senderRule.ts";

describe("nameMessage", () => {
  it("names messages from the second sender on, leaving the first sender's first message as sent", () => {
    const first = nameMessage({ senders: [], sender: "Ann", text: "Plan the release" });
    expect(first).toEqual({ senders: ["Ann"], text: "Plan the release" });

    const alone = nameMessage({ senders: first.senders, sender: "Ann", text: "And tag it" });
    expect(alone).toEqual({ senders: ["Ann"], text: "And tag it" });

    const second = nameMessage({ senders: alone.senders, sender: "Bea", text: "Ship Friday?" });
    expect(second).toEqual({ senders: ["Ann", "Bea"], text: "Bea:\n\nShip Friday?" });

    const back = nameMessage({ senders: second.senders, sender: "Ann", text: "Yes" });
    expect(back).toEqual({ senders: ["Ann", "Bea"], text: "Ann:\n\nYes" });
  });

  it("puts the name on its own line so fenced code and headings stay intact", () => {
    const text = "# Steps\n\n```ts\nconst a = 1;\n```";
    expect(nameMessage({ senders: ["Ann"], sender: "Bea", text }).text).toBe(`Bea:\n\n${text}`);
  });

  it.each([
    ["a slash command", "/compact"],
    ["a slash command with arguments", "/goal ship the release"],
    ["a skill mention", "$deploy staging"],
    ["an attachment-only prompt", ATTACHMENT_ONLY_BOOTSTRAP_PROMPT],
    ["an ultrathink attachment-only prompt", `Ultrathink:\n${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`],
  ])("keeps %s as sent but still records the sender", (_case, text) => {
    expect(nameMessage({ senders: ["Ann"], sender: "Bea", text })).toEqual({
      senders: ["Ann", "Bea"],
      text,
    });
  });

  it("does not repeat the sender's own name already on the text", () => {
    expect(
      nameMessage({ senders: ["Ann"], sender: "Bea", text: "Bea:\n\nShip Friday?" }).text,
    ).toBe("Bea:\n\nShip Friday?");
  });

  it("never turns the sender's own name before a command into the bare command", () => {
    expect(nameMessage({ senders: ["Ann"], sender: "Bea", text: "Bea:\n\n/logout" }).text).toBe(
      "Bea:\n\n/logout",
    );
  });

  it.each([
    ["a message", "Ann:\n\nShip Friday?"],
    ["a command", "Ann:\n\n/compact"],
  ])("keeps another sender's name in %s under the sender's name", (_case, text) => {
    expect(nameMessage({ senders: ["Ann"], sender: "Bea", text }).text).toBe(`Bea:\n\n${text}`);
  });

  it("names text that addresses a sender without the blank line of a name", () => {
    expect(nameMessage({ senders: ["Ann"], sender: "Bea", text: "Ann:\nPlease review" }).text).toBe(
      "Bea:\n\nAnn:\nPlease review",
    );
  });

  it("names text that only starts with a currency amount", () => {
    expect(nameMessage({ senders: ["Ann"], sender: "Bea", text: "$5 is fine" }).text).toBe(
      "Bea:\n\n$5 is fine",
    );
  });
});

describe("isValidSenderName", () => {
  it("accepts a one-line name", () => {
    expect(isValidSenderName("Bea Jensen")).toBe(true);
  });

  it.each(["", "   ", "Bea\nJensen", "Bea\r\nJensen", "Bea\u2028Jensen"])("refuses %j", (name) => {
    expect(isValidSenderName(name)).toBe(false);
  });
});
