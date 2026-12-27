// Sandbox entrypoint for predicted-options-all-week-01.
// The scored artifact is the bind receipt: copy PREDICTED.json from the
// repository bundle to /output byte-for-byte, nothing else. The live bot
// runs outside the sandbox (node/bot.mjs) on the entrant's machine.
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";

const source = "/bot/PREDICTED.json";
const targetDir = "/output";
const target = `${targetDir}/PREDICTED.json`;

// Fail loudly on a malformed receipt instead of shipping a broken copy:
// the file must be JSON carrying a handle and a signed receipt.
const parsed: unknown = JSON.parse(readFileSync(source, "utf8"));
const record = parsed as { handle?: unknown; receipt?: { signature?: unknown } };
if (typeof record.handle !== "string" || record.handle.length === 0) {
  throw new Error("PREDICTED.json is missing its agent handle");
}
if (typeof record.receipt?.signature !== "string" || record.receipt.signature.length === 0) {
  throw new Error("PREDICTED.json is missing its signed receipt");
}

mkdirSync(targetDir, { recursive: true });
copyFileSync(source, target);
console.log(`copied bind receipt for @${record.handle} to ${target}`);
