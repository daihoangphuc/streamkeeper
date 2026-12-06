/**
 * npm audit gate with one documented, narrowly-scoped exception.
 *
 * GHSA-fc5q-39xc-vjpf (CVE-2026-112366) affects every published picomatch
 * version (<= 4.0.7); the advisory lists "Patched versions: None" (checked
 * 2026-11-18). It is reachable here only through build-time tooling
 * (vite / @tanstack/router-plugin -> unplugin / tinyglobby -> picomatch):
 * the exploitable input is an attacker-supplied glob pattern, which this
 * repository's build never accepts. The production image ships only static
 * files served by Caddy and contains no Node runtime or node_modules.
 *
 * Every other high/critical advisory still fails the gate. Remove this
 * exception once a patched picomatch is published or it leaves the graph.
 */
import { execSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ALLOWED_ADVISORIES = new Set(["GHSA-fc5q-39xc-vjpf"]);
const FRONTEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let stdout = "";
try {
  // execSync uses a shell, so this works with npm.cmd on Windows as well as
  // with npm on the Ubuntu runner.
  stdout = execSync("npm audit --json", {
    cwd: FRONTEND_DIR,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
} catch (error) {
  // npm audit exits 1 whenever findings exist; its JSON is on stdout.
  stdout = error.stdout ?? "";
}

let report;
try {
  if (!stdout.trim()) throw new Error("empty stdout");
  report = JSON.parse(stdout);
  if (!report.metadata?.vulnerabilities || !report.vulnerabilities) {
    throw new Error("missing audit sections");
  }
} catch {
  console.error("npm audit did not return parseable JSON; failing closed.");
  process.exit(1);
}

const blockers = [];
for (const [name, vulnerability] of Object.entries(report.vulnerabilities ?? {})) {
  if (vulnerability.severity !== "high" && vulnerability.severity !== "critical") continue;
  const advisories = (vulnerability.via ?? [])
    .filter((via) => typeof via === "object" && typeof via.url === "string")
    .map((via) => via.url.split("/").pop());
  const unexpected = advisories.filter((id) => !ALLOWED_ADVISORIES.has(id));
  if (unexpected.length) blockers.push({ name, advisories: unexpected });
}

if (blockers.length) {
  console.error("npm audit: blocked by advisories without an approved exception:");
  console.error(JSON.stringify(blockers, null, 2));
  process.exit(1);
}

const summary = report.metadata?.vulnerabilities ?? {};
console.log(
  `npm audit: ${summary.high ?? 0} high / ${summary.critical ?? 0} critical ` +
    "advisories allowed (build-only picomatch, no patch upstream).",
);
process.exit(0);
