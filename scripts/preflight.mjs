#!/usr/bin/env node
/**
 * Release preflight gate for Muad'Dib (muaddib-mcp).
 * Uses Node.js builtins only — zero external dependencies.
 *
 * Checks run in order:
 * 1. build            — npm run build (TypeScript compile)
 * 2. test             — npm test (unit + trust conformance suites)
 * 3. links            — relative markdown link verification across all .md files
 * 4. pack --dry-run   — npm pack --dry-run using an isolated temp npm cache
 * 5. audit            — scans repo files for personal user paths and secret tokens
 * Optional flags (used by CI conformance reporting; default off):
 *   --report-dir <dir>   Writes conformance-report.md and conformance-report.json
 *                        into <dir> (does not touch the repository tree).
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const IGNORED_DIRS = new Set([".git", "node_modules", "dist"]);

function parseCliArgs(argv) {
  let reportDir = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--report-dir" && argv[i + 1]) {
      reportDir = argv[++i];
    } else if (argv[i].startsWith("--report-dir=")) {
      reportDir = argv[i].slice("--report-dir=".length);
    }
  }
  return { reportDir };
}

const CLI_ARGS = parseCliArgs(process.argv.slice(2));

function runNpm(args) {
  const isWin = process.platform === "win32";
  const result = isWin
    ? spawnSync("cmd.exe", ["/d", "/s", "/c", "npm", ...args], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      })
    : spawnSync("npm", args, {
        cwd: REPO_ROOT,
        encoding: "utf8",
      });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  };
}

function walkFiles(dir, predicate) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, predicate));
    } else if (entry.isFile() && predicate(full, entry.name)) {
      out.push(full);
    }
  }
  return out.sort();
}

function checkBuild() {
  const started = Date.now();
  const res = runNpm(["run", "build"]);
  const ms = Date.now() - started;
  if (res.status !== 0) {
    return {
      name: "build",
      ok: false,
      ms,
      detail: (res.stderr || res.stdout || "tsc failed").trim().split(/\r?\n/)[0],
    };
  }
  return { name: "build", ok: true, ms, detail: "tsc exited 0" };
}

function parseTapConformanceSuite(output) {
  const lines = output.split(/\r?\n/);
  const cases = [];
  let inConformance = false;

  for (const line of lines) {
    if (/^# Subtest:\s+Muad'Dib trust & contract conformance\s*$/.test(line)) {
      inConformance = true;
      continue;
    }
    if (inConformance && /^(?:ok|not ok) \d+ - Muad'Dib trust & contract conformance/.test(line)) {
      inConformance = false;
      continue;
    }
    if (inConformance) {
      const m = /^\s{4}(ok|not ok) \d+ - (.+)$/.exec(line);
      if (m) {
        cases.push({
          name: m[2].trim(),
          ok: m[1] === "ok",
        });
      }
    }
  }

  return cases;
}

function checkTest() {
  const started = Date.now();
  const res = runNpm(["test"]);
  const ms = Date.now() - started;
  const combined = `${res.stdout}\n${res.stderr}`;
  const totalMatch = /^# tests (\d+)/m.exec(combined);
  const passMatch = /^# pass (\d+)/m.exec(combined);
  const failMatch = /^# fail (\d+)/m.exec(combined);
  const suitesMatch = /^# suites (\d+)/m.exec(combined);
  const conformanceCases = parseTapConformanceSuite(combined);

  const testStats = {
    total: totalMatch ? Number(totalMatch[1]) : null,
    pass: passMatch ? Number(passMatch[1]) : null,
    fail: failMatch ? Number(failMatch[1]) : null,
    suites: suitesMatch ? Number(suitesMatch[1]) : null,
    conformanceCases,
  };

  if (res.status !== 0) {
    return {
      name: "test",
      ok: false,
      ms,
      detail: `${passMatch?.[1] ?? "?"} pass, ${failMatch?.[1] ?? "?"} fail`,
      testStats,
    };
  }
  return {
    name: "test",
    ok: true,
    ms,
    detail: `${passMatch?.[1] ?? "?"}/${totalMatch?.[1] ?? passMatch?.[1] ?? "?"} passed (${suitesMatch?.[1] ?? "?"} suites)`,
    testStats,
  };
}

function checkLinks() {
  const started = Date.now();
  const mdFiles = walkFiles(REPO_ROOT, (_full, name) => name.endsWith(".md"));
  let checked = 0;
  const broken = [];
  const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;

  for (const file of mdFiles) {
    const text = fs.readFileSync(file, "utf8");
    // Strip fenced code blocks so example snippets do not trigger false positives.
    const withoutCode = text.replace(/```[\s\S]*?```/g, "");
    let match;
    while ((match = linkRe.exec(withoutCode)) !== null) {
      const rawTarget = match[1].trim().split(/\s+/)[0];
      if (
        !rawTarget ||
        rawTarget.startsWith("#") ||
        /^[a-z][a-z0-9+.-]*:/i.test(rawTarget)
      ) {
        continue;
      }
      checked++;
      const cleanRel = rawTarget.split("#")[0].split("?")[0];
      const resolved = path.resolve(path.dirname(file), cleanRel);
      if (!fs.existsSync(resolved)) {
        broken.push(`${path.relative(REPO_ROOT, file)} -> ${rawTarget}`);
      }
    }
  }

  const ms = Date.now() - started;
  if (broken.length > 0) {
    return {
      name: "links",
      ok: false,
      ms,
      detail: `${broken.length} broken (${broken[0]})`,
    };
  }
  return {
    name: "links",
    ok: true,
    ms,
    detail: `${checked} links across ${mdFiles.length} .md files, 0 broken`,
  };
}

function checkPackDryRun() {
  const started = Date.now();
  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), "muaddib-pack-cache-"));
  try {
    const res = runNpm(["pack", "--dry-run", "--cache", tmpCache]);
    const ms = Date.now() - started;
    const combined = `${res.stdout}\n${res.stderr}`;
    if (res.status !== 0) {
      return {
        name: "pack --dry-run",
        ok: false,
        ms,
        detail: (res.stderr || res.stdout || "npm pack failed").trim().split(/\r?\n/)[0],
      };
    }
    const filesMatch = /total files:\s*(\d+)/i.exec(combined);
    const sizeMatch = /package size:\s*([^\r\n]+)/i.exec(combined);
    const tgzMatch = /(muaddib-mcp-[^\s]+\.tgz)/i.exec(combined);
    return {
      name: "pack --dry-run",
      ok: true,
      ms,
      detail: `${tgzMatch?.[1] ?? "tarball"} (${filesMatch?.[1] ?? "?"} files, ${sizeMatch?.[1]?.trim() ?? "?"})`,
    };
  } finally {
    fs.rmSync(tmpCache, { recursive: true, force: true });
  }
}

function checkAudit() {
  const started = Date.now();
  const files = walkFiles(REPO_ROOT, (_full, name) => name !== "package-lock.json");

  const personalPathRe =
    /(?:[A-Za-z]:\\Users\\[^\\\s"'`]+|\/Users\/[^/\s"'`]+|\/home\/[^/\s"'`]+)/g;
  const secretRe =
    /(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|npm_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/g;

  const findings = [];
  for (const file of files) {
    // Skip checking this script's own regex literal definitions.
    if (path.resolve(file) === path.resolve(__filename)) continue;
    const content = fs.readFileSync(file, "utf8");
    const rel = path.relative(REPO_ROOT, file);

    const pathHits = content.match(personalPathRe);
    if (pathHits) {
      findings.push(`${rel}: personal path (${pathHits[0]})`);
    }
    const secretHits = content.match(secretRe);
    if (secretHits) {
      findings.push(`${rel}: secret pattern detected`);
    }
  }

  const ms = Date.now() - started;
  if (findings.length > 0) {
    return {
      name: "audit",
      ok: false,
      ms,
      detail: `${findings.length} issue(s): ${findings[0]}`,
    };
  }
  return {
    name: "audit",
    ok: true,
    ms,
    detail: `${files.length} files scanned, 0 personal paths, 0 secrets`,
  };
}

function formatTable(rows) {
  const headers = ["Check", "Status", "Time", "Detail"];
  const data = rows.map((r) => [
    r.name,
    r.ok ? "PASS" : "FAIL",
    `${r.ms}ms`,
    r.detail,
  ]);
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...data.map((row) => row[i].length)),
  );
  const sep = `+${widths.map((w) => "-".repeat(w + 2)).join("+")}+`;
  const renderRow = (cols) =>
    `| ${cols.map((c, i) => c.padEnd(widths[i])).join(" | ")} |`;

  return [
    sep,
    renderRow(headers),
    sep,
    ...data.map(renderRow),
    sep,
  ].join("\n");
}

const pkg = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
);

console.log(`Muad'Dib Release Preflight (${pkg.name}@${pkg.version})\n`);

const results = [
  checkBuild(),
  checkTest(),
  checkLinks(),
  checkPackDryRun(),
  checkAudit(),
];

console.log(formatTable(results));
console.log("");

const allPassed = results.every((r) => r.ok);

function writeConformanceReport(reportDir) {
  fs.mkdirSync(reportDir, { recursive: true });
  const testResult = results.find((r) => r.name === "test");
  const stats = testResult?.testStats ?? {
    total: null,
    pass: null,
    fail: null,
    suites: null,
    conformanceCases: [],
  };
  const conformanceCases = stats.conformanceCases ?? [];
  const conformancePass = conformanceCases.filter((c) => c.ok).length;
  const generatedAt = new Date().toISOString();

  const jsonReport = {
    package: pkg.name,
    version: pkg.version,
    generated_at: generatedAt,
    node_version: process.version,
    ok: allPassed,
    checks: results.map(({ name, ok, ms, detail }) => ({
      name,
      status: ok ? "PASS" : "FAIL",
      duration_ms: ms,
      detail,
    })),
    tests: {
      total: stats.total,
      passed: stats.pass,
      failed: stats.fail,
      suites: stats.suites,
    },
    conformance: {
      passed: conformancePass,
      total: conformanceCases.length,
      cases: conformanceCases,
    },
  };

  const mdLines = [
    `# Muad'Dib Preflight & Conformance Report`,
    "",
    `- **Package:** \`${pkg.name}@${pkg.version}\``,
    `- **Overall Status:** ${allPassed ? "PASS" : "FAIL"} (${results.filter((r) => r.ok).length}/${results.length} checks)`,
    `- **Node.js:** \`${process.version}\``,
    `- **Generated:** \`${generatedAt}\``,
    "",
    "## Preflight Summary",
    "",
    "| Check | Status | Duration | Detail |",
    "| --- | :---: | ---: | --- |",
    ...results.map(
      (r) => `| \`${r.name}\` | ${r.ok ? "PASS" : "FAIL"} | ${r.ms}ms | ${r.detail} |`,
    ),
    "",
    "## Test & Trust Conformance Summary",
    "",
    `- **Total tests:** ${stats.pass ?? "?"}/${stats.total ?? "?"} passed (${stats.fail ?? "?"} failed across ${stats.suites ?? "?"} suites)`,
    `- **Trust & contract conformance checks:** ${conformancePass}/${conformanceCases.length} passed`,
    "",
  ];

  if (conformanceCases.length > 0) {
    mdLines.push(
      "| Conformance Assertion | Status |",
      "| --- | :---: |",
      ...conformanceCases.map(
        (c) => `| ${c.name.replace(/\|/g, "\\|")} | ${c.ok ? "PASS" : "FAIL"} |`,
      ),
      "",
    );
  }

  fs.writeFileSync(
    path.join(reportDir, "conformance-report.md"),
    `${mdLines.join("\n")}\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(reportDir, "conformance-report.json"),
    `${JSON.stringify(jsonReport, null, 2)}\n`,
    "utf8",
  );
}

if (CLI_ARGS.reportDir) {
  writeConformanceReport(CLI_ARGS.reportDir);
}

if (allPassed) {
  console.log(`Preflight PASSED (${results.length}/${results.length} checks).`);
  process.exit(0);
} else {
  const failed = results.filter((r) => !r.ok).map((r) => r.name);
  console.error(`Preflight FAILED: ${failed.join(", ")}.`);
  process.exit(1);
}
