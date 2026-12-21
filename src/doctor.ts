import fs from "node:fs";
import { ACCOUNTS, type Account } from "./accounts.js";
import { SCRIPT, install, nameOf, settingsOf } from "./hookInstall.js";
import { readAccountHooks } from "./hooksHealth.js";

/**
 * `tc doctor` — idempotently (re)install the Session Controller hook block into the
 * user's Claude Code settings, or (with --check) just report what's there.
 *
 * The hooks are what give the board accurate, near-instant state. They're a hand-edit in
 * ~/.claude/settings.json, which a Claude update can silently overwrite — this command is
 * the one-shot repair for when the health banner goes red, and the one-command setup for
 * a new machine / teammate.
 */

function verify(a: Account): string[] {
  const s = readAccountHooks(a);
  console.log("");
  console.log(`  settings:  ${s.settingsFound ? settingsOf(a) : `not found (${settingsOf(a)})`}${nameOf(a)}`);
  console.log(`  wired:     ${s.installedEvents.length ? s.installedEvents.join(", ") : "none"}`);
  if (s.missingRequired.length) console.log(`  MISSING:   ${s.missingRequired.join(", ")}`);
  return s.missingRequired;
}

function main(): void {
  const check = process.argv.includes("--check") || process.argv.includes("--dry-run");

  console.log(`\n  ✈  Session Controller — hooks doctor${check ? " (check only)" : ""}\n`);

  if (!fs.existsSync(SCRIPT)) {
    console.error(`  ✗ hook script missing: ${SCRIPT}\n    (are you running from the repo?)\n`);
    process.exit(1);
  }

  if (check) {
    const missing = ACCOUNTS.flatMap(verify);
    console.log(`  script:    ${SCRIPT}`);
    console.log(missing.length ? "\n  → run `pnpm doctor` to install the missing hooks.\n" : "\n  ✓ all required hooks are wired.\n");
    process.exit(missing.length ? 1 : 0);
  }

  // every account (~/.claude and any ~/.claude-<name>), so a second login is tracked too
  const ok = ACCOUNTS.map((a) => install(a)).every(Boolean);

  // make sure the script is executable (the hook runs it via bash, but be tidy)
  try {
    fs.chmodSync(SCRIPT, 0o755);
    console.log("  • ensured tc-state.sh is executable");
  } catch {
    /* non-fatal — the hook invokes it via `bash` anyway */
  }

  const missing = ACCOUNTS.flatMap(verify);
  console.log(`  script:    ${SCRIPT}`);
  if (!ok || missing.length) {
    console.error(`\n  ✗ still missing after install: ${[...new Set(missing)].join(", ") || "see errors above"}\n`);
    process.exit(1);
  }
  console.log("\n  ✓ hooks installed. New sessions pick them up immediately; restart any running session to switch it off the inferred fallback.\n");
}

main();
