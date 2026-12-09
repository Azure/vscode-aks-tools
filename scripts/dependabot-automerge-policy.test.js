"use strict";

const assert = require("node:assert/strict");

const {
    POLICY,
    PolicyRejection,
    classifyDependencyState,
    classifyVersionChange,
    isPolicyManagedAutoMerge,
    normaliseMode,
    parseRequirement,
    parseStrictVersion,
    readConfiguredMode,
    verifyPullRequestProtections,
} = require("./dependabot-automerge-policy");

function registryEntry(name, version, extra = {}) {
    const archiveName = name.includes("/") ? name.slice(name.indexOf("/") + 1) : name;
    return {
        version,
        resolved: `https://registry.npmjs.org/${name}/-/${archiveName}-${version}.tgz`,
        integrity: `sha512-${version.replaceAll(".", "A")}AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=`,
        ...extra,
    };
}

function manifest(requirement = "^1.2.3") {
    return {
        name: "fixture",
        version: "1.0.0",
        scripts: { test: "node test.js" },
        dependencies: { example: requirement },
    };
}

function lockfile(version, requirement, dependencyVersion, extraEntry = {}, legacy = false) {
    const entry = registryEntry("example", dependencyVersion, extraEntry);
    const lock = {
        name: "fixture",
        version: "1.0.0",
        lockfileVersion: version,
        requires: true,
        packages: {
            "": {
                name: "fixture",
                version: "1.0.0",
                dependencies: { example: requirement },
            },
            "node_modules/example": entry,
        },
    };
    if (legacy) {
        lock.dependencies = {
            example: {
                version: dependencyVersion,
                resolved: entry.resolved,
                integrity: entry.integrity,
            },
        };
    }
    return lock;
}

function dependencyDiff(previousVersion, newVersion, vulnerabilities = []) {
    return [
        {
            change_type: "removed",
            manifest: "package-lock.json",
            ecosystem: "npm",
            name: "example",
            version: previousVersion,
            scope: "runtime",
            vulnerabilities: [],
        },
        {
            change_type: "added",
            manifest: "package-lock.json",
            ecosystem: "npm",
            name: "example",
            version: newVersion,
            scope: "runtime",
            vulnerabilities,
        },
    ];
}

function classifyFixture({
    previousRequirement = "^1.2.3",
    newRequirement = "^1.2.4",
    previousVersion = "1.2.3",
    newVersion = "1.2.4",
    mode = "report",
    lockfileVersion = 3,
    previousExtra = {},
    newExtra = {},
    vulnerabilities = [],
} = {}) {
    const project = {
        manifest: "package.json",
        lockfile: "package-lock.json",
        lockfileVersion,
    };
    return classifyDependencyState({
        baseManifest: manifest(previousRequirement),
        headManifest: manifest(newRequirement),
        baseLockfile: lockfile(
            lockfileVersion,
            previousRequirement,
            previousVersion,
            previousExtra,
            lockfileVersion === 2,
        ),
        headLockfile: lockfile(lockfileVersion, newRequirement, newVersion, newExtra, lockfileVersion === 2),
        dependencyDiff: dependencyDiff(previousVersion, newVersion, vulnerabilities),
        project,
        mode,
    });
}

function rejectsPolicy(callback, pattern) {
    assert.throws(callback, (error) => error instanceof PolicyRejection && pattern.test(error.message));
}

describe("strict version policy", () => {
    it("parses stable semantic versions", () => {
        assert.deepEqual(parseStrictVersion("12.3.4", "fixture"), {
            raw: "12.3.4",
            major: 12,
            minor: 3,
            patch: 4,
        });
    });

    for (const version of ["1.2", "v1.2.3", "01.2.3", "1.2.3-beta.1", "1.2.3+build"]) {
        it(`rejects unsupported version ${version}`, () => {
            rejectsPolicy(() => parseStrictVersion(version, "fixture"), /stable X\.Y\.Z/);
        });
    }

    it("classifies patch and minor updates", () => {
        assert.equal(classifyVersionChange("example", "1.2.3", "1.2.4"), "patch");
        assert.equal(classifyVersionChange("example", "1.2.3", "1.3.0"), "minor");
    });

    it("rejects major and 0.x minor updates", () => {
        rejectsPolicy(() => classifyVersionChange("example", "1.2.3", "2.0.0"), /major update/);
        rejectsPolicy(() => classifyVersionChange("example", "0.2.3", "0.3.0"), /0\.x minor/);
    });

    it("rejects denied dependencies", () => {
        rejectsPolicy(() => classifyVersionChange("@types/vscode", "1.125.0", "1.126.0"), /manual review/);
    });
});

describe("manifest requirement policy", () => {
    it("supports exact and caret requirements", () => {
        assert.deepEqual(parseRequirement("1.2.3", "fixture"), { operator: "", version: "1.2.3" });
        assert.deepEqual(parseRequirement("^1.2.3", "fixture"), { operator: "^", version: "1.2.3" });
    });

    it("rejects range widening and aliases", () => {
        rejectsPolicy(() => parseRequirement("~1.2.3", "fixture"), /exact or caret/);
        rejectsPolicy(() => parseRequirement("npm:example@^1.2.3", "fixture"), /exact or caret/);
    });
});

describe("dependency state classifier", () => {
    it("accepts a simple patch update", () => {
        const result = classifyFixture();
        assert.equal(result.level, "patch");
        assert.equal(result.directChanges.length, 1);
        assert.equal(result.lockChanges.length, 1);
    });

    it("accepts lockfile v2 only when its legacy tree agrees", () => {
        const result = classifyFixture({ lockfileVersion: 2 });
        assert.equal(result.level, "patch");
    });

    it("accepts a minor update in report and minor modes", () => {
        for (const mode of ["report", "minor"]) {
            const result = classifyFixture({
                previousRequirement: "^1.2.3",
                newRequirement: "^1.3.0",
                previousVersion: "1.2.3",
                newVersion: "1.3.0",
                mode,
            });
            assert.equal(result.level, "minor");
        }
    });

    it("rejects a minor update in patch mode", () => {
        rejectsPolicy(
            () =>
                classifyFixture({
                    previousRequirement: "^1.2.3",
                    newRequirement: "^1.3.0",
                    previousVersion: "1.2.3",
                    newVersion: "1.3.0",
                    mode: "patch",
                }),
            /Minor updates are not enabled/,
        );
    });

    it("rejects dependency metadata changes", () => {
        rejectsPolicy(
            () => classifyFixture({ newExtra: { dependencies: { transitive: "^1.0.0" } } }),
            /metadata beyond version/,
        );
    });

    it("rejects a known vulnerability in the added dependency", () => {
        rejectsPolicy(
            () => classifyFixture({ vulnerabilities: [{ severity: "low", advisory_ghsa_id: "GHSA-test" }] }),
            /known vulnerability/,
        );
    });

    it("rejects dependency graph records that disagree with the lockfile", () => {
        const project = { manifest: "package.json", lockfile: "package-lock.json", lockfileVersion: 3 };
        rejectsPolicy(
            () =>
                classifyDependencyState({
                    baseManifest: manifest("^1.2.3"),
                    headManifest: manifest("^1.2.4"),
                    baseLockfile: lockfile(3, "^1.2.3", "1.2.3"),
                    headLockfile: lockfile(3, "^1.2.4", "1.2.4"),
                    dependencyDiff: dependencyDiff("1.2.3", "1.2.5"),
                    project,
                    mode: "report",
                }),
            /do not exactly match/,
        );
    });

    it("rejects added package paths", () => {
        const baseManifest = manifest("^1.2.3");
        const headManifest = manifest("^1.2.4");
        const baseLockfile = lockfile(3, "^1.2.3", "1.2.3");
        const headLockfile = lockfile(3, "^1.2.4", "1.2.4");
        headLockfile.packages["node_modules/new-package"] = registryEntry("new-package", "1.0.0");
        rejectsPolicy(
            () =>
                classifyDependencyState({
                    baseManifest,
                    headManifest,
                    baseLockfile,
                    headLockfile,
                    dependencyDiff: dependencyDiff("1.2.3", "1.2.4"),
                    project: { manifest: "package.json", lockfile: "package-lock.json", lockfileVersion: 3 },
                    mode: "report",
                }),
            /adds, removes, or moves/,
        );
    });

    it("rejects an inconsistent lockfile v2 legacy tree", () => {
        const headLockfile = lockfile(2, "^1.2.4", "1.2.4", {}, true);
        headLockfile.dependencies.example.version = "1.2.3";
        rejectsPolicy(
            () =>
                classifyDependencyState({
                    baseManifest: manifest("^1.2.3"),
                    headManifest: manifest("^1.2.4"),
                    baseLockfile: lockfile(2, "^1.2.3", "1.2.3", {}, true),
                    headLockfile,
                    dependencyDiff: dependencyDiff("1.2.3", "1.2.4"),
                    project: { manifest: "package.json", lockfile: "package-lock.json", lockfileVersion: 2 },
                    mode: "report",
                }),
            /legacy .* disagrees on version/,
        );
    });
});

describe("auto-merge ownership", () => {
    it("recognizes only the policy marker from github-actions", () => {
        assert.equal(
            isPolicyManagedAutoMerge({
                enabledBy: { __typename: "Bot", login: "github-actions", databaseId: 41898282 },
                mergeMethod: "SQUASH",
                commitBody: POLICY.policyMarker,
            }),
            true,
        );
        assert.equal(
            isPolicyManagedAutoMerge({
                enabledBy: { __typename: "User", login: "maintainer" },
                mergeMethod: "SQUASH",
                commitBody: POLICY.policyMarker,
            }),
            false,
        );
        assert.equal(
            isPolicyManagedAutoMerge({
                enabledBy: { __typename: "Bot", login: "github-actions", databaseId: 1 },
                mergeMethod: "SQUASH",
                commitBody: POLICY.policyMarker,
            }),
            false,
        );
    });
});

describe("effective pull request protections", () => {
    function protectedState() {
        return {
            headRefOid: "a".repeat(40),
            isDraft: false,
            mergeable: "MERGEABLE",
            mergeStateStatus: "BLOCKED",
            mergeQueue: null,
            reviewDecision: "APPROVED",
            reviews: {
                totalCount: 1,
                nodes: [
                    {
                        state: "APPROVED",
                        author: { __typename: "User", login: "maintainer" },
                        commit: { oid: "a".repeat(40) },
                    },
                ],
            },
            commits: {
                nodes: [
                    {
                        commit: {
                            statusCheckRollup: {
                                contexts: {
                                    totalCount: POLICY.requiredChecks.length,
                                    nodes: POLICY.requiredChecks.map((check) => ({
                                        __typename: "CheckRun",
                                        name: check.context,
                                        status: "COMPLETED",
                                        conclusion: "SUCCESS",
                                        isRequired: true,
                                        checkSuite: { app: { databaseId: check.appId } },
                                    })),
                                },
                            },
                        },
                    },
                ],
            },
        };
    }

    it("accepts required successful checks and a human approval of the current head", () => {
        assert.doesNotThrow(() => verifyPullRequestProtections(protectedState(), "a".repeat(40)));
    });

    it("rejects optional or incorrectly sourced checks", () => {
        const optional = protectedState();
        optional.commits.nodes[0].commit.statusCheckRollup.contexts.nodes[0].isRequired = false;
        rejectsPolicy(() => verifyPullRequestProtections(optional, "a".repeat(40)), /required check/);

        const wrongApp = protectedState();
        wrongApp.commits.nodes[0].commit.statusCheckRollup.contexts.nodes[0].checkSuite.app.databaseId = 1;
        rejectsPolicy(() => verifyPullRequestProtections(wrongApp, "a".repeat(40)), /required check/);
    });

    it("rejects a stale or bot approval", () => {
        const stale = protectedState();
        stale.reviews.nodes[0].commit.oid = "b".repeat(40);
        rejectsPolicy(() => verifyPullRequestProtections(stale, "a".repeat(40)), /human approval/);

        const bot = protectedState();
        bot.reviews.nodes[0].author = { __typename: "Bot", login: "review-bot" };
        rejectsPolicy(() => verifyPullRequestProtections(bot, "a".repeat(40)), /human approval/);
    });

    it("allows pending required checks and review while auto-merge waits", () => {
        const state = protectedState();
        state.reviewDecision = "REVIEW_REQUIRED";
        state.reviews.nodes = [];
        state.reviews.totalCount = 0;
        const check = state.commits.nodes[0].commit.statusCheckRollup.contexts.nodes[0];
        check.status = "IN_PROGRESS";
        check.conclusion = null;
        assert.doesNotThrow(() => verifyPullRequestProtections(state, "a".repeat(40)));
    });

    it("rejects a failed required check", () => {
        const state = protectedState();
        const check = state.commits.nodes[0].commit.statusCheckRollup.contexts.nodes[0];
        check.conclusion = "FAILURE";
        rejectsPolicy(() => verifyPullRequestProtections(state, "a".repeat(40)), /failed/);
    });

    it("rejects merge queue semantics", () => {
        const state = protectedState();
        state.mergeQueue = { id: "queue" };
        rejectsPolicy(() => verifyPullRequestProtections(state, "a".repeat(40)), /Merge queues/);
    });

    it("rejects an already clean pull request instead of directly merging", () => {
        const state = protectedState();
        state.mergeStateStatus = "CLEAN";
        rejectsPolicy(() => verifyPullRequestProtections(state, "a".repeat(40)), /pending native merge requirement/);
    });
});

describe("mode normalization", () => {
    it("fails unknown and empty values closed to report mode", () => {
        assert.equal(normaliseMode(undefined), "report");
        assert.equal(normaliseMode("unexpected"), "report");
        assert.equal(normaliseMode("patch"), "patch");
        assert.equal(normaliseMode("minor"), "minor");
    });
});

describe("CODEOWNED policy configuration", () => {
    it("reads the repository policy mode", () => {
        assert.equal(readConfiguredMode(), "report");
    });
});
