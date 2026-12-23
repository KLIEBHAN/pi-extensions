import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { parse } from "yaml";

interface LockPackage {
  version?: string;
}

const projectRoot = resolve(import.meta.dirname, "..");
const manifest = JSON.parse(readFileSync(resolve(projectRoot, "package.json"), "utf8")) as {
  devDependencies: Record<string, string>;
};
const lock = JSON.parse(readFileSync(resolve(projectRoot, "package-lock.json"), "utf8")) as {
  lockfileVersion: number;
  packages: Record<string, LockPackage>;
};
const ciWorkflowSource = readFileSync(resolve(projectRoot, ".github", "workflows", "ci.yml"), "utf8");
function compareVersions(left: string, right: string): number {
  const leftParts = left.split(".").map(Number);
  const rightParts = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

function lockedVersions(packageName: string): Array<[path: string, version: string]> {
  const rootPath = `node_modules/${packageName}`;
  return Object.entries(lock.packages)
    .filter(([path, entry]) =>
      (path === rootPath || path.endsWith(`/${rootPath}`)) && typeof entry.version === "string"
    )
    .map(([path, entry]) => {
      assert.match(entry.version!, /^\d+\.\d+\.\d+$/, `${path} must use a three-part numeric version`);
      return [path, entry.version!];
    });
}

/**
 * The full-tree audit command. Command-line flags outrank `.npmrc` files and
 * `npm_config_*` environment variables, so each flag pins one way the audit
 * could otherwise be narrowed silently:
 * - `--audit-level=info`: npm defaults to `low`, so an `info` advisory or an
 *   ambient `audit-level` would otherwise exit 0;
 * - `--offline=false`: an ambient `offline` skips the registry request and
 *   reports a clean tree;
 * - `--include=...`: npm drops included types from any ambient `omit`, such as
 *   the one `NODE_ENV=production` implies.
 */
const FULL_AUDIT_COMMAND =
  "npm audit --audit-level=info --offline=false --include=prod --include=dev --include=optional --include=peer";

type WorkflowStep = {
  run?: unknown;
  if?: unknown;
  env?: unknown;
  shell?: unknown;
  "working-directory"?: unknown;
  "continue-on-error"?: unknown;
};
type WorkflowJob = {
  steps?: WorkflowStep[];
  if?: unknown;
  env?: unknown;
  defaults?: unknown;
  "continue-on-error"?: unknown;
};

test("CI audits the complete dependency tree in a step nothing can disable", () => {
  const workflow = parse(ciWorkflowSource) as {
    on?: unknown;
    env?: unknown;
    defaults?: unknown;
    jobs?: Record<string, WorkflowJob>;
  };
  // Every pull request and every push to main must reach the audit; a path or
  // branch filter on pull requests would let some changes skip it.
  assert.deepEqual(
    workflow.on,
    { push: { branches: ["main"] }, pull_request: null, workflow_dispatch: null },
    "CI must run unfiltered on pull requests and on pushes to main",
  );
  const releaseAudit = workflow.jobs?.["release-audit"];
  assert.ok(releaseAudit, "CI must define the release-audit job");
  assert.ok(Array.isArray(releaseAudit.steps), "release-audit must define steps");

  const auditSteps = releaseAudit.steps.filter(
    (step) => typeof step.run === "string" && (step.run.startsWith("npm audit") || step.run.includes("audit:dependencies")),
  );
  assert.deepEqual(auditSteps.map((step) => step.run), ["npm run audit:dependencies"], "release-audit must run the full audit");

  // A condition, a tolerated failure, or injected npm configuration would turn
  // the audit into a step that can pass without auditing anything.
  for (const [label, holder] of [["workflow", workflow], ["release-audit job", releaseAudit], ["audit step", auditSteps[0]!]] as const) {
    assert.equal(holder.env, undefined, `the ${label} must not set environment variables for the audit`);
  }
  // A different shell or working directory could run something other than the
  // repository's audit script while the step still reports success.
  assert.equal(workflow.defaults, undefined, "the workflow must not change how run steps execute");
  assert.equal(releaseAudit.defaults, undefined, "the release-audit job must not change how run steps execute");
  assert.equal(auditSteps[0]!.shell, undefined, "the audit step must use the default shell");
  assert.equal(auditSteps[0]!["working-directory"], undefined, "the audit step must run in the repository root");
  for (const [label, holder] of [["release-audit job", releaseAudit], ["audit step", auditSteps[0]!]] as const) {
    assert.equal(holder.if, undefined, `the ${label} must not be conditional`);
    assert.equal(holder["continue-on-error"], undefined, `the ${label} must not tolerate failure`);
  }
});

test("the audit script runs a full npm audit that cannot be narrowed", () => {
  const scripts = (JSON.parse(readFileSync(resolve(projectRoot, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  }).scripts;

  // Exact equality: the workflow assertion above would otherwise be satisfied
  // by a script that no longer audits the complete tree at every severity.
  assert.equal(scripts["audit:dependencies"], FULL_AUDIT_COMMAND);
});

test("Pi development packages stay on one exact version", () => {
  const packageNames = [
    "@earendil-works/pi-ai",
    "@earendil-works/pi-coding-agent",
    "@earendil-works/pi-tui",
  ];
  const versions = packageNames.map((packageName) => manifest.devDependencies[packageName]);
  assert.ok(versions.every((version) => /^\d+\.\d+\.\d+$/.test(version)), "Pi packages must use exact versions");
  assert.equal(new Set(versions).size, 1, "Pi packages must be upgraded together");

  for (const [index, packageName] of packageNames.entries()) {
    assert.equal(lock.packages[`node_modules/${packageName}`]?.version, versions[index]);
  }
});

test("lockfile excludes the resolved brace-expansion and protobufjs advisory ranges", () => {
  assert.equal(lock.lockfileVersion, 3, "dependency path checks require npm lockfileVersion 3");
  assert.ok(
    lockedVersions("protobufjs").some(([path]) => path === "node_modules/protobufjs"),
    "root-level dependency entries must be included in advisory checks",
  );

  const vulnerableBraceExpansion = lockedVersions("brace-expansion").filter(([, version]) =>
    compareVersions(version, "3.0.0") >= 0 && compareVersions(version, "5.0.7") < 0
  );
  assert.deepEqual(
    vulnerableBraceExpansion,
    [],
    "package-lock.json must not contain versions affected by GHSA-3jxr-9vmj-r5cp",
  );

  const vulnerableProtobufjs = lockedVersions("protobufjs").filter(([, version]) =>
    compareVersions(version, "7.5.0") >= 0 && compareVersions(version, "7.6.4") <= 0
  );
  assert.deepEqual(
    vulnerableProtobufjs,
    [],
    "package-lock.json must not contain versions affected by GHSA-j3f2-48v5-ccww",
  );

  const vulnerableCrossSpawn = lockedVersions("cross-spawn").filter(([, version]) =>
    compareVersions(version, "7.0.0") >= 0 && compareVersions(version, "7.1.0") <= 0
  );
  assert.deepEqual(
    vulnerableCrossSpawn,
    [],
    "package-lock.json must not contain versions affected by cross-spawn command/argument injection advisories",
  );

  const vulnerableMinimatch = lockedVersions("minimatch").filter(([, version]) =>
    compareVersions(version, "7.4.0") >= 0 && compareVersions(version, "11.0.9") <= 0
  );
  assert.deepEqual(
    vulnerableMinimatch,
    [],
    "package-lock.json must not contain versions affected by minimatch advisories (<= 11.0.9)",
  );

  const vulnerableWs = lockedVersions("ws").filter(([, version]) =>
    compareVersions(version, "8.0.0") >= 0 && compareVersions(version, "8.22.2") <= 0
  );
  assert.deepEqual(
    vulnerableWs,
    [],
    "package-lock.json must not contain versions affected by GHSA-37g9-w4hg-h9qr",
  );

  const vulnerableSemver = lockedVersions("semver").filter(([, version]) =>
    compareVersions(version, "7.0.0") >= 0 && compareVersions(version, "7.8.5") <= 0
  );
  assert.deepEqual(
    vulnerableSemver,
    [],
    "package-lock.json must not contain versions affected by GHSA-rfgr-cjwv-66j6",
  );
});
