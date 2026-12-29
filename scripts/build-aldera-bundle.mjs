// Build the verified JSON bundle for the Aldera browser plugin manifest.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
const root = path.resolve(import.meta.dirname, "..");
const manifest = readFileSync(path.join(root, "aldera/plugin.json"), "utf8");
const files = [["plugin.json", manifest]];
for (const entry of JSON.parse(manifest).entries ?? []) files.push([entry.page, readFileSync(path.join(root, "aldera", entry.page), "utf8")]);
const bytes = Buffer.from(JSON.stringify(files));
const out = path.join(root, "aldera/browser.plugin.json");
const check = process.argv.includes("--check");
if (check) {
	const existing = readFileSync(out, "utf8");
	if (existing !== bytes.toString("utf8")) { console.error("aldera/browser.plugin.json 过期，请运行 npm run build:aldera"); process.exit(1); }
} else {
	writeFileSync(out, bytes.toString("utf8"));
}
console.log(JSON.stringify({ file: "aldera/browser.plugin.json", bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }));
