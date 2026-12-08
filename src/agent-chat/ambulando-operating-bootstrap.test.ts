import { expect, test } from "bun:test";
import { buildInitialDirectChatEnvelope } from "./direct-chat-prompt-envelope";
import { parseFlightDeckOptions } from "../flightdeck-pg/cli-options";
import { usageText } from "../flightdeck-pg/cli-help";

test("managed Agent Direct bootstrap requires operating skill before history and prompt", () => {
  const prompt = buildInitialDirectChatEnvelope({ metadata: {}, history: [], prompts: [] });
  expect(prompt.startsWith("Step 1: Load “Working with Ambulando and NStack”")).toBe(true);
  expect(prompt).toContain("working-with-ambulando-and-nstack");
  expect(prompt).toContain("report the missing skill");
});

test("navigation and attachment commands advertised by help are accepted by parser", () => {
  for (const args of [["channels", "list", "--scope", "scope"], ["message", "show", "message"],
    ["attachment", "download", "object", "--message", "message", "--out", "image.png"]]) {
    expect(parseFlightDeckOptions(args).positionals).toEqual(args.slice(0, args[0] === "channels" ? 2 : 3));
  }
  expect(usageText()).toContain("channels list");
  expect(usageText()).toContain("attachment download");
});
