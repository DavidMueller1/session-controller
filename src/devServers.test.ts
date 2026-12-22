import { test } from "node:test";
import assert from "node:assert/strict";
import { isClaude } from "./devServers.js";

test("isClaude: Claude Code processes are never dev servers", () => {
  assert.equal(isClaude("claude --resume 4e328908-b542-47ad-9b9f-5c7ffcd3a4a7"), true);
  assert.equal(isClaude("/Users/x/Library/Application Support/Claude/claude-code/2.1.353/claude --resume x"), true);
  assert.equal(isClaude("/opt/homebrew/bin/claude"), true);
  assert.equal(isClaude("node /repo/node_modules/.bin/vite --port 5173"), false);
  assert.equal(isClaude("pnpm claude-docs dev"), false);
});
