"use strict";

const fs = require("node:fs");

const POLICY = Object.freeze({
    repository: "Azure/vscode-aks-tools",
    repositoryId: 184343377,
    baseBranch: "main",
    dependabot: Object.freeze({
        login: "dependabot[bot]",
        id: 49699333,
        email: "49699333+dependabot[bot]@users.noreply.github.com",
    }),
    githubCommitter: Object.freeze({
        login: "web-flow",
        id: 19864447,
        name: "GitHub",
        email: "noreply@github.com",
    }),
    githubActions: Object.freeze({
        login: "github-actions",
        id: 41898282,
    }),
    policyMarker: "<!-- vscode-aks-tools:dependabot-automerge-policy:v1 -->",
    maximumDirectChanges: 5,
    maximumResolvedChanges: 25,
    deniedDependencies: new Set(["@types/vscode"]),
    projects: Object.freeze({
        root: Object.freeze({
            manifest: "package.json",
            lockfile: "package-lock.json",
            lockfileVersion: 3,
        }),
        webview: Object.freeze({
            manifest: "webview-ui/package.json",
            lockfile: "webview-ui/package-lock.json",
            lockfileVersion: 2,
        }),
    }),
    requiredChecks: Object.freeze([
        Object.freeze({ context: "build (ubuntu-latest)", appId: 15368 }),
        Object.freeze({ context: "build (macos-latest)", appId: 15368 }),
        Object.freeze({ context: "build (windows-latest)", appId: 15368 }),
        Object.freeze({ context: "fuzz (22.x)", appId: 15368 }),
        Object.freeze({ context: "dependency-review", appId: 15368 }),
        Object.freeze({ context: "Analyze (typescript)", appId: 15368 }),
        Object.freeze({ context: "pr-size", appId: 15368 }),
        Object.freeze({ context: "CodeQL", appId: 57789 }),
        Object.freeze({ context: "license/cla", appId: 95686 }),
    ]),
});

const DEPENDENCY_SECTIONS = Object.freeze([
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
]);
const UPDATED_LOCK_FIELDS = new Set(["version", "resolved", "integrity"]);
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const CONFIG_PATH = ".github/dependabot-automerge-policy.json";
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const STRICT_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const INTEGRITY_PATTERN = /^sha512-[A-Za-z0-9+/]+={0,2}$/;

class PolicyRejection extends Error {}

class GitHubApiError extends Error {
    constructor(status, method, path) {
        super(`GitHub API request failed with status ${status}: ${method} ${path}`);
        this.status = status;
    }
}

function reject(message) {
    throw new PolicyRejection(message);
}

function assertPolicy(condition, message) {
    if (!condition) {
        reject(message);
    }
}

function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertPlainObject(value, label) {
    assertPolicy(isPlainObject(value), `${label} must be a JSON object`);
}

function sortedKeys(value) {
    return Object.keys(value).sort();
}

function stableValue(value) {
    if (Array.isArray(value)) {
        return value.map(stableValue);
    }
    if (isPlainObject(value)) {
        return Object.fromEntries(sortedKeys(value).map((key) => [key, stableValue(value[key])]));
    }
    return value;
}

function valuesEqual(left, right) {
    return JSON.stringify(stableValue(left)) === JSON.stringify(stableValue(right));
}

function omitKeys(value, omitted) {
    return Object.fromEntries(Object.entries(value).filter(([key]) => !omitted.has(key)));
}

function parseStrictVersion(value, label) {
    assertPolicy(typeof value === "string", `${label} must be a string`);
    const match = STRICT_VERSION_PATTERN.exec(value);
    assertPolicy(match, `${label} must be a stable X.Y.Z version`);
    const version = {
        raw: value,
        major: Number(match[1]),
        minor: Number(match[2]),
        patch: Number(match[3]),
    };
    assertPolicy(
        Number.isSafeInteger(version.major) &&
            Number.isSafeInteger(version.minor) &&
            Number.isSafeInteger(version.patch),
        `${label} contains an unsafe numeric component`,
    );
    return version;
}

function compareVersions(previous, next) {
    for (const component of ["major", "minor", "patch"]) {
        if (previous[component] !== next[component]) {
            return previous[component] < next[component] ? 1 : -1;
        }
    }
    return 0;
}

function classifyVersionChange(name, previousValue, nextValue) {
    assertPolicy(PACKAGE_NAME_PATTERN.test(name), `Unsupported npm package name: ${name}`);
    assertPolicy(!POLICY.deniedDependencies.has(name), `${name} always requires manual review`);

    const previous = parseStrictVersion(previousValue, `${name} previous version`);
    const next = parseStrictVersion(nextValue, `${name} new version`);
    assertPolicy(compareVersions(previous, next) === 1, `${name} must move to a newer version`);
    assertPolicy(previous.major === next.major, `${name} is a major update`);

    if (previous.minor !== next.minor) {
        assertPolicy(previous.major !== 0, `${name} is a 0.x minor update`);
        return "minor";
    }

    assertPolicy(previous.patch !== next.patch, `${name} does not contain a version change`);
    return "patch";
}

function parseRequirement(value, label) {
    assertPolicy(typeof value === "string", `${label} must be a string`);
    const match = /^(\^?)(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value);
    assertPolicy(match, `${label} must be an exact or caret X.Y.Z requirement`);
    return {
        operator: match[1],
        version: `${match[2]}.${match[3]}.${match[4]}`,
    };
}

function maximumLevel(changes) {
    return changes.some((change) => change.level === "minor") ? "minor" : "patch";
}

function compareManifests(baseManifest, headManifest) {
    assertPlainObject(baseManifest, "Base package.json");
    assertPlainObject(headManifest, "Head package.json");

    const dependencySections = new Set(DEPENDENCY_SECTIONS);
    assertPolicy(
        valuesEqual(omitKeys(baseManifest, dependencySections), omitKeys(headManifest, dependencySections)),
        "package.json changes fields outside supported dependency requirements",
    );

    const changes = [];
    for (const section of DEPENDENCY_SECTIONS) {
        const baseDependencies = baseManifest[section] ?? {};
        const headDependencies = headManifest[section] ?? {};
        assertPlainObject(baseDependencies, `Base package.json ${section}`);
        assertPlainObject(headDependencies, `Head package.json ${section}`);
        assertPolicy(
            valuesEqual(sortedKeys(baseDependencies), sortedKeys(headDependencies)),
            `${section} adds or removes a direct dependency`,
        );

        for (const name of sortedKeys(baseDependencies)) {
            if (baseDependencies[name] === headDependencies[name]) {
                continue;
            }
            const previous = parseRequirement(baseDependencies[name], `${name} previous requirement`);
            const next = parseRequirement(headDependencies[name], `${name} new requirement`);
            assertPolicy(previous.operator === next.operator, `${name} changes its requirement operator`);
            changes.push({
                name,
                section,
                previousVersion: previous.version,
                newVersion: next.version,
                level: classifyVersionChange(name, previous.version, next.version),
            });
        }
    }

    assertPolicy(
        changes.length <= POLICY.maximumDirectChanges,
        `Pull request changes ${changes.length} direct dependencies; the maximum is ${POLICY.maximumDirectChanges}`,
    );
    return changes;
}

function packageNameFromPath(path, entry) {
    const marker = "node_modules/";
    const markerIndex = path.lastIndexOf(marker);
    assertPolicy(markerIndex >= 0, `Unsupported package-lock path: ${path}`);
    const pathName = path.slice(markerIndex + marker.length);
    const name = entry.name ?? pathName;
    assertPolicy(typeof name === "string" && PACKAGE_NAME_PATTERN.test(name), `Unsupported package name at ${path}`);
    return name;
}

function validateRegistryEntry(name, entry, label) {
    const version = parseStrictVersion(entry.version, `${label} version`);
    assertPolicy(typeof entry.resolved === "string", `${label} is missing a resolved URL`);
    let resolved;
    try {
        resolved = new URL(entry.resolved);
    } catch {
        reject(`${label} has an invalid resolved URL`);
    }
    assertPolicy(
        resolved.protocol === "https:" &&
            resolved.hostname === "registry.npmjs.org" &&
            resolved.port === "" &&
            resolved.username === "" &&
            resolved.password === "" &&
            resolved.search === "" &&
            resolved.hash === "",
        `${label} does not resolve from the npm registry`,
    );
    const archiveName = name.includes("/") ? name.slice(name.indexOf("/") + 1) : name;
    assertPolicy(
        resolved.pathname === `/${name}/-/${archiveName}-${version.raw}.tgz`,
        `${label} resolved URL does not match ${name}@${version.raw}`,
    );
    assertPolicy(
        typeof entry.integrity === "string" && INTEGRITY_PATTERN.test(entry.integrity),
        `${label} is missing a SHA-512 integrity value`,
    );
    assertPolicy(!POLICY.deniedDependencies.has(name), `${name} always requires manual review`);
}

function validateLegacyLockfile(lockfile, label) {
    assertPlainObject(lockfile.dependencies, `${label} legacy dependencies`);
    const seenPaths = new Set();
    const allowedLegacyKeys = new Set([
        "version",
        "resolved",
        "integrity",
        "dev",
        "optional",
        "devOptional",
        "requires",
        "dependencies",
    ]);

    function walk(dependencies, parentPath) {
        assertPlainObject(dependencies, `${label} legacy dependency tree`);
        for (const [name, node] of Object.entries(dependencies)) {
            assertPolicy(PACKAGE_NAME_PATTERN.test(name), `${label} contains an unsupported legacy package name`);
            assertPlainObject(node, `${label} legacy dependency ${name}`);
            for (const key of Object.keys(node)) {
                assertPolicy(
                    allowedLegacyKeys.has(key),
                    `${label} legacy dependency ${name} has unsupported field ${key}`,
                );
            }

            const path = parentPath ? `${parentPath}/node_modules/${name}` : `node_modules/${name}`;
            assertPolicy(!seenPaths.has(path), `${label} contains duplicate legacy path ${path}`);
            seenPaths.add(path);
            const packageEntry = lockfile.packages[path];
            assertPlainObject(packageEntry, `${label} package entry ${path}`);

            for (const key of ["version", "resolved", "integrity"]) {
                assertPolicy(node[key] === packageEntry[key], `${label} legacy ${path} disagrees on ${key}`);
            }
            for (const key of ["dev", "optional", "devOptional"]) {
                assertPolicy(
                    Boolean(node[key]) === Boolean(packageEntry[key]),
                    `${label} legacy ${path} disagrees on ${key}`,
                );
            }
            const expectedRequirements = {
                ...(packageEntry.dependencies ?? {}),
                ...(packageEntry.optionalDependencies ?? {}),
            };
            assertPolicy(
                valuesEqual(node.requires ?? {}, expectedRequirements),
                `${label} legacy ${path} has inconsistent requirements`,
            );
            if (node.dependencies !== undefined) {
                walk(node.dependencies, path);
            }
        }
    }

    walk(lockfile.dependencies, "");
    const packagePaths = Object.keys(lockfile.packages).filter(Boolean);
    assertPolicy(
        seenPaths.size === packagePaths.length && packagePaths.every((path) => seenPaths.has(path)),
        `${label} legacy dependency tree does not cover every package path`,
    );
}

function validateLockfile(lockfile, manifest, project, label) {
    assertPlainObject(lockfile, label);
    assertPolicy(lockfile.lockfileVersion === project.lockfileVersion, `${label} has an unsupported lockfile version`);
    assertPlainObject(lockfile.packages, `${label} packages`);
    assertPlainObject(lockfile.packages[""], `${label} root package`);

    const allowedTopLevel = new Set(["name", "version", "lockfileVersion", "requires", "packages"]);
    if (project.lockfileVersion === 2) {
        allowedTopLevel.add("dependencies");
    }
    for (const key of Object.keys(lockfile)) {
        assertPolicy(allowedTopLevel.has(key), `${label} contains unsupported top-level field ${key}`);
    }

    for (const section of DEPENDENCY_SECTIONS) {
        assertPolicy(
            valuesEqual(lockfile.packages[""][section] ?? {}, manifest[section] ?? {}),
            `${label} root ${section} does not match package.json`,
        );
    }

    for (const [path, entry] of Object.entries(lockfile.packages)) {
        assertPolicy(
            path === "" || path.includes("node_modules/"),
            `${label} contains unsupported package path ${path}`,
        );
        assertPlainObject(entry, `${label} package entry ${path || "<root>"}`);
    }

    if (project.lockfileVersion === 2) {
        validateLegacyLockfile(lockfile, label);
    }
}

function compareLockfiles(baseLockfile, headLockfile, baseManifest, headManifest, project, directChanges) {
    validateLockfile(baseLockfile, baseManifest, project, "Base package-lock.json");
    validateLockfile(headLockfile, headManifest, project, "Head package-lock.json");

    const changingTopLevel = new Set(["packages", "dependencies"]);
    assertPolicy(
        valuesEqual(omitKeys(baseLockfile, changingTopLevel), omitKeys(headLockfile, changingTopLevel)),
        "package-lock.json changes unsupported top-level metadata",
    );

    const rootDependencySections = new Set(DEPENDENCY_SECTIONS);
    assertPolicy(
        valuesEqual(
            omitKeys(baseLockfile.packages[""], rootDependencySections),
            omitKeys(headLockfile.packages[""], rootDependencySections),
        ),
        "package-lock.json changes unsupported root package metadata",
    );

    const basePaths = sortedKeys(baseLockfile.packages);
    const headPaths = sortedKeys(headLockfile.packages);
    assertPolicy(valuesEqual(basePaths, headPaths), "package-lock.json adds, removes, or moves a package path");

    const changes = [];
    for (const path of basePaths) {
        if (path === "") {
            continue;
        }
        const previousEntry = baseLockfile.packages[path];
        const nextEntry = headLockfile.packages[path];
        if (valuesEqual(previousEntry, nextEntry)) {
            continue;
        }

        const name = packageNameFromPath(path, nextEntry);
        assertPolicy(
            valuesEqual(omitKeys(previousEntry, UPDATED_LOCK_FIELDS), omitKeys(nextEntry, UPDATED_LOCK_FIELDS)),
            `${name} changes lockfile metadata beyond version, resolution, and integrity`,
        );
        validateRegistryEntry(name, previousEntry, `${name} previous lock entry`);
        validateRegistryEntry(name, nextEntry, `${name} new lock entry`);
        assertPolicy(
            previousEntry.integrity !== nextEntry.integrity,
            `${name} keeps the same integrity after changing version`,
        );
        changes.push({
            path,
            name,
            previousVersion: previousEntry.version,
            newVersion: nextEntry.version,
            level: classifyVersionChange(name, previousEntry.version, nextEntry.version),
        });
    }

    assertPolicy(changes.length > 0, "package-lock.json does not contain a resolved dependency update");
    assertPolicy(
        changes.length <= POLICY.maximumResolvedChanges,
        `Pull request changes ${changes.length} resolved dependencies; the maximum is ${POLICY.maximumResolvedChanges}`,
    );

    const changesByPath = new Map(changes.map((change) => [change.path, change]));
    for (const directChange of directChanges) {
        const lockChange = changesByPath.get(`node_modules/${directChange.name}`);
        assertPolicy(lockChange, `${directChange.name} requirement changed without a matching top-level lock entry`);
        assertPolicy(
            lockChange.newVersion === directChange.newVersion,
            `${directChange.name} package.json and package-lock.json versions disagree`,
        );
    }

    return changes;
}

function setEquals(left, right) {
    return left.size === right.size && [...left].every((item) => right.has(item));
}

function crossCheckDependencyDiff(records, lockChanges, expectedManifest) {
    assertPolicy(Array.isArray(records), "Dependency Review response must be an array");
    const expectedRemoved = new Set();
    const expectedAdded = new Set();
    const actualRemoved = new Set();
    const actualAdded = new Set();

    for (const change of lockChanges) {
        const removedKey = `${change.name}@${change.previousVersion}`;
        const addedKey = `${change.name}@${change.newVersion}`;
        assertPolicy(
            !expectedRemoved.has(removedKey) && !expectedAdded.has(addedKey),
            `Lockfile contains an ambiguous duplicate transition for ${change.name}`,
        );
        expectedRemoved.add(removedKey);
        expectedAdded.add(addedKey);
    }

    for (const record of records) {
        assertPlainObject(record, "Dependency Review record");
        assertPolicy(
            record.manifest === expectedManifest,
            `Dependency Review returned unexpected manifest ${record.manifest}`,
        );
        assertPolicy(record.ecosystem === "npm", "Dependency Review returned a non-npm ecosystem");
        assertPolicy(PACKAGE_NAME_PATTERN.test(record.name), "Dependency Review returned an invalid package name");
        parseStrictVersion(record.version, `Dependency Review ${record.name} version`);
        assertPolicy(
            ["runtime", "development", "unknown"].includes(record.scope),
            `Dependency Review returned unsupported scope ${record.scope}`,
        );
        assertPolicy(
            ["added", "removed"].includes(record.change_type),
            "Dependency Review returned an unknown change type",
        );

        const key = `${record.name}@${record.version}`;
        if (record.change_type === "added") {
            assertPolicy(
                Array.isArray(record.vulnerabilities),
                `Dependency Review omitted vulnerabilities for ${record.name}`,
            );
            assertPolicy(
                record.vulnerabilities.length === 0,
                `${record.name}@${record.version} has a known vulnerability`,
            );
            assertPolicy(!actualAdded.has(key), `Dependency Review returned duplicate added record ${key}`);
            actualAdded.add(key);
        } else {
            assertPolicy(!actualRemoved.has(key), `Dependency Review returned duplicate removed record ${key}`);
            actualRemoved.add(key);
        }
    }

    assertPolicy(
        setEquals(actualAdded, expectedAdded) && setEquals(actualRemoved, expectedRemoved),
        "Dependency Review records do not exactly match the lockfile version changes",
    );
}

function classifyDependencyState({
    baseManifest,
    headManifest,
    baseLockfile,
    headLockfile,
    dependencyDiff,
    project,
    mode,
}) {
    const directChanges = compareManifests(baseManifest, headManifest);
    const lockChanges = compareLockfiles(
        baseLockfile,
        headLockfile,
        baseManifest,
        headManifest,
        project,
        directChanges,
    );
    crossCheckDependencyDiff(dependencyDiff, lockChanges, project.lockfile);

    const level = maximumLevel([...directChanges, ...lockChanges]);
    if (normaliseMode(mode) === "patch") {
        assertPolicy(level === "patch", "Minor updates are not enabled in patch mode");
    }
    return { directChanges, lockChanges, level };
}

function normaliseMode(value) {
    return value === "patch" || value === "minor" ? value : "report";
}

function isActiveMode(value) {
    return value === "patch" || value === "minor";
}

function readConfiguredMode(path = CONFIG_PATH) {
    let config;
    try {
        config = JSON.parse(fs.readFileSync(path, "utf8"));
    } catch {
        reject(`${path} is missing or invalid JSON`);
    }
    assertPlainObject(config, path);
    assertPolicy(valuesEqual(sortedKeys(config), ["mode"]), `${path} contains unsupported fields`);
    assertPolicy(
        ["report", "patch", "minor", "off"].includes(config.mode),
        `${path} mode must be report, patch, minor, or off`,
    );
    return config.mode;
}

function isPolicyManagedAutoMerge(autoMergeRequest) {
    return Boolean(
        autoMergeRequest &&
        autoMergeRequest.enabledBy?.__typename === "Bot" &&
        autoMergeRequest.enabledBy?.login === POLICY.githubActions.login &&
        autoMergeRequest.enabledBy?.databaseId === POLICY.githubActions.id &&
        autoMergeRequest.mergeMethod === "SQUASH" &&
        autoMergeRequest.commitBody === POLICY.policyMarker,
    );
}

function escapeMarkdown(value) {
    return String(value)
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll("\\", "\\\\")
        .replaceAll("|", "\\|")
        .replaceAll("`", "\\`")
        .replace(/[\r\n]+/g, " ");
}

function writeOutput(name, value) {
    if (!process.env.GITHUB_OUTPUT) {
        return;
    }
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${String(value).replace(/[\r\n]+/g, " ")}\n`);
}

function writeSummary(lines) {
    const text = `${lines.join("\n")}\n`;
    if (process.env.GITHUB_STEP_SUMMARY) {
        fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
    } else {
        process.stdout.write(text);
    }
}

class GitHubApi {
    constructor(token, repository) {
        assertPolicy(typeof token === "string" && token.length > 0, "A GitHub token is required");
        this.token = token;
        this.repository = repository;
    }

    async request(path, { method = "GET", body, accept = "application/vnd.github+json" } = {}) {
        const url = new URL(path, "https://api.github.com");
        assertPolicy(url.origin === "https://api.github.com", "Refusing to call a non-GitHub API origin");
        const response = await fetch(url, {
            method,
            redirect: "error",
            headers: {
                Accept: accept,
                Authorization: `Bearer ${this.token}`,
                "Content-Type": "application/json",
                "User-Agent": "vscode-aks-tools-dependabot-policy",
                "X-GitHub-Api-Version": "2022-11-28",
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const contentLength = Number(response.headers.get("content-length") ?? 0);
        if (contentLength > MAX_RESPONSE_BYTES) {
            throw new Error(`GitHub API response is larger than ${MAX_RESPONSE_BYTES} bytes`);
        }
        const text = await response.text();
        if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) {
            throw new Error(`GitHub API response is larger than ${MAX_RESPONSE_BYTES} bytes`);
        }
        if (!response.ok) {
            throw new GitHubApiError(response.status, method, `${url.pathname}${url.search}`);
        }
        return { response, text };
    }

    async json(path, options) {
        const result = await this.request(path, options);
        try {
            return { data: result.text ? JSON.parse(result.text) : null, headers: result.response.headers };
        } catch {
            throw new Error(`GitHub API returned invalid JSON for ${path}`);
        }
    }

    async paginate(path, maximumItems = 500) {
        const items = [];
        let next = path;
        for (let page = 0; next && page < 10; page += 1) {
            const { data, headers } = await this.json(next);
            if (!Array.isArray(data)) {
                throw new Error(`GitHub API pagination endpoint returned a non-array for ${path}`);
            }
            items.push(...data);
            if (items.length > maximumItems) {
                throw new Error(`GitHub API pagination exceeded ${maximumItems} items for ${path}`);
            }
            const link = headers.get("link") ?? "";
            const match = /<([^>]+)>;\s*rel="next"/.exec(link);
            if (!match) {
                next = null;
                continue;
            }
            const nextUrl = new URL(match[1]);
            if (nextUrl.origin !== "https://api.github.com") {
                throw new Error("GitHub API pagination returned a non-GitHub origin");
            }
            next = `${nextUrl.pathname}${nextUrl.search}`;
        }
        if (next) {
            throw new Error(`GitHub API pagination exceeded 10 pages for ${path}`);
        }
        return items;
    }

    async graphql(query, variables) {
        const { data } = await this.json("/graphql", { method: "POST", body: { query, variables } });
        if (!isPlainObject(data) || (Array.isArray(data.errors) && data.errors.length > 0)) {
            throw new Error("GitHub GraphQL request failed");
        }
        return data.data;
    }

    async content(path, ref) {
        assertPolicy(SHA_PATTERN.test(ref), "Content reference must be a full commit SHA");
        const encodedPath = path.split("/").map(encodeURIComponent).join("/");
        const { text } = await this.request(
            `/repos/${this.repository}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
            { accept: "application/vnd.github.raw+json" },
        );
        return text;
    }
}

function parseJsonDocument(text, label) {
    try {
        const value = JSON.parse(text);
        assertPlainObject(value, label);
        return value;
    } catch (error) {
        if (error instanceof PolicyRejection) {
            throw error;
        }
        reject(`${label} is not valid JSON`);
    }
}

function validateLivePullRequest(pr) {
    assertPlainObject(pr, "Pull request");
    assertPolicy(
        pr.user?.login === POLICY.dependabot.login && pr.user?.id === POLICY.dependabot.id,
        "Author is not Dependabot",
    );
    assertPolicy(pr.base?.repo?.id === POLICY.repositoryId, "Base repository identity does not match policy");
    assertPolicy(pr.head?.repo?.id === POLICY.repositoryId, "Dependabot branch is not in the protected repository");
    assertPolicy(pr.base?.ref === POLICY.baseBranch, `Base branch must be ${POLICY.baseBranch}`);
    assertPolicy(
        typeof pr.head?.ref === "string" && pr.head.ref.startsWith("dependabot/npm_and_yarn/"),
        "Pull request is not an npm Dependabot update",
    );
    assertPolicy(pr.state === "open", "Pull request is not open");
    assertPolicy(pr.draft === false, "Pull request is a draft");
    assertPolicy(!pr.labels?.some((label) => label.name === "do-not-merge"), "Pull request has do-not-merge label");
    assertPolicy(
        SHA_PATTERN.test(pr.base?.sha ?? "") && SHA_PATTERN.test(pr.head?.sha ?? ""),
        "Pull request has invalid commit SHAs",
    );
}

async function verifyCommitProvenance(api, pr, commits) {
    assertPolicy(pr.commits === 1 && commits.length === 1, "Pull request must contain exactly one commit");
    const commit = commits[0];
    assertPolicy(commit.sha === pr.head.sha, "Dependabot commit is not the current head commit");
    assertPolicy(
        commit.author?.login === POLICY.dependabot.login && commit.author?.id === POLICY.dependabot.id,
        "Commit author identity is not Dependabot",
    );
    assertPolicy(
        commit.committer?.login === POLICY.githubCommitter.login && commit.committer?.id === POLICY.githubCommitter.id,
        "Commit committer identity is not GitHub web-flow",
    );
    assertPolicy(
        commit.commit?.author?.name === POLICY.dependabot.login &&
            commit.commit?.author?.email === POLICY.dependabot.email,
        "Commit author metadata is not canonical Dependabot metadata",
    );
    assertPolicy(
        commit.commit?.committer?.name === POLICY.githubCommitter.name &&
            commit.commit?.committer?.email === POLICY.githubCommitter.email,
        "Commit committer metadata is not canonical GitHub metadata",
    );
    assertPolicy(
        commit.commit?.verification?.verified === true && commit.commit?.verification?.reason === "valid",
        "Commit signature is not verified by GitHub",
    );

    const [owner, repository] = POLICY.repository.split("/");
    const result = await api.graphql(
        `query CommitProvenance($owner: String!, $repository: String!, $oid: GitObjectID!) {
            repository(owner: $owner, name: $repository) {
                object(oid: $oid) {
                    ... on Commit {
                        oid
                        parents(first: 2) { totalCount nodes { oid } }
                        signature {
                            isValid
                            wasSignedByGitHub
                            state
                            signer { login databaseId }
                        }
                    }
                }
            }
        }`,
        { owner, repository, oid: pr.head.sha },
    );
    const graphCommit = result?.repository?.object;
    assertPolicy(graphCommit?.oid === pr.head.sha, "GraphQL did not return the current head commit");
    assertPolicy(
        graphCommit.parents?.totalCount === 1 && graphCommit.parents?.nodes?.[0]?.oid === pr.base.sha,
        "Dependabot commit is not directly based on the recorded base commit",
    );
    assertPolicy(
        graphCommit.signature?.isValid === true &&
            graphCommit.signature?.wasSignedByGitHub === true &&
            graphCommit.signature?.state === "VALID" &&
            graphCommit.signature?.signer?.login === POLICY.githubCommitter.login &&
            graphCommit.signature?.signer?.databaseId === POLICY.githubCommitter.id,
        "Commit does not have the expected GitHub-generated signature",
    );
}

function selectProject(files, changedFiles) {
    assertPolicy(files.length === changedFiles, "GitHub file pagination did not match changed_files count");
    assertPolicy(files.length > 0 && files.length <= 2, "Pull request must change one or two files");
    const names = new Set();
    for (const file of files) {
        assertPolicy(
            file.status === "modified" && !file.previous_filename,
            "Pull request adds, deletes, or renames a file",
        );
        names.add(file.filename);
    }

    for (const project of Object.values(POLICY.projects)) {
        const allowed = new Set([project.manifest, project.lockfile]);
        if ([...names].every((name) => allowed.has(name)) && names.has(project.lockfile)) {
            return project;
        }
    }
    reject("Pull request changes files outside one supported npm project");
}

async function fetchDependencyDiff(api, baseSha, headSha) {
    const path = `/repos/${POLICY.repository}/dependency-graph/compare/${baseSha}...${headSha}`;
    const { data, headers } = await api.json(path);
    const warnings = headers.get("x-github-dependency-graph-snapshot-warnings") ?? "";
    assertPolicy(warnings.trim() === "", "GitHub dependency graph returned snapshot warnings");
    assertPolicy(
        !/(?:^|,)\s*<[^>]+>;\s*rel="next"/.test(headers.get("link") ?? ""),
        "Dependency Review response is incomplete",
    );
    return data;
}

async function classifyPullRequest(api, pullRequestNumber, mode) {
    const { data: pr } = await api.json(`/repos/${POLICY.repository}/pulls/${pullRequestNumber}`);
    validateLivePullRequest(pr);

    const [commits, files] = await Promise.all([
        api.paginate(`/repos/${POLICY.repository}/pulls/${pullRequestNumber}/commits?per_page=100`, 100),
        api.paginate(`/repos/${POLICY.repository}/pulls/${pullRequestNumber}/files?per_page=100`, 100),
    ]);
    await verifyCommitProvenance(api, pr, commits);
    const project = selectProject(files, pr.changed_files);

    const [baseManifestText, headManifestText, baseLockfileText, headLockfileText, dependencyDiff] = await Promise.all([
        api.content(project.manifest, pr.base.sha),
        api.content(project.manifest, pr.head.sha),
        api.content(project.lockfile, pr.base.sha),
        api.content(project.lockfile, pr.head.sha),
        fetchDependencyDiff(api, pr.base.sha, pr.head.sha),
    ]);

    const state = classifyDependencyState({
        baseManifest: parseJsonDocument(baseManifestText, "Base package.json"),
        headManifest: parseJsonDocument(headManifestText, "Head package.json"),
        baseLockfile: parseJsonDocument(baseLockfileText, "Base package-lock.json"),
        headLockfile: parseJsonDocument(headLockfileText, "Head package-lock.json"),
        dependencyDiff,
        project,
        mode,
    });
    return { pr, project, ...state };
}

async function getAutoMergeState(api, pullRequestNumber) {
    const [owner, repository] = POLICY.repository.split("/");
    const result = await api.graphql(
        `query AutoMergeState($owner: String!, $repository: String!, $number: Int!) {
            repository(owner: $owner, name: $repository) {
                pullRequest(number: $number) {
                    id
                    autoMergeRequest {
                        enabledAt
                        enabledBy { __typename login ... on Bot { databaseId } }
                        mergeMethod
                        commitHeadline
                        commitBody
                    }
                }
            }
        }`,
        { owner, repository, number: pullRequestNumber },
    );
    const pullRequest = result?.repository?.pullRequest;
    if (!pullRequest?.id) {
        throw new Error("GraphQL did not return the pull request");
    }
    return pullRequest;
}

async function disablePolicyAutoMerge(api, pullRequestNumber) {
    const state = await getAutoMergeState(api, pullRequestNumber);
    if (!isPolicyManagedAutoMerge(state.autoMergeRequest)) {
        return false;
    }
    await api.graphql(
        `mutation DisableAutoMerge($input: DisablePullRequestAutoMergeInput!) {
            disablePullRequestAutoMerge(input: $input) { clientMutationId }
        }`,
        { input: { pullRequestId: state.id } },
    );
    return true;
}

function verifyPullRequestProtections(state, headSha) {
    assertPolicy(state?.headRefOid === headSha, "Protected-state query returned a different head commit");
    assertPolicy(state.isDraft === false, "Pull request became a draft before auto-merge mutation");
    assertPolicy(state.mergeQueue === null, "Merge queues are not supported by this policy");
    assertPolicy(state.mergeable === "MERGEABLE", "Pull request is not mergeable");
    assertPolicy(state.mergeStateStatus === "BLOCKED", "Pull request must have a pending native merge requirement");
    const reviews = state.reviews;
    assertPolicy(
        reviews?.totalCount <= 100 && Array.isArray(reviews?.nodes),
        "Pull request review query is incomplete",
    );
    const humanApprovedHead = reviews.nodes.some(
        (review) =>
            review.state === "APPROVED" &&
            review.commit?.oid === headSha &&
            review.author?.__typename === "User" &&
            review.author?.login !== POLICY.dependabot.login,
    );
    if (state.reviewDecision === "APPROVED") {
        assertPolicy(humanApprovedHead, "Approved review state does not include a human approval of the current head");
    } else {
        assertPolicy(state.reviewDecision === "REVIEW_REQUIRED", "Pull request has changes requested");
    }

    const contexts = state.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts;
    assertPolicy(contexts?.totalCount <= 100 && Array.isArray(contexts?.nodes), "Required check query is incomplete");
    for (const context of contexts.nodes) {
        if (context.__typename !== "CheckRun" || context.isRequired !== true) {
            continue;
        }
        assertPolicy(
            context.status !== "COMPLETED" || context.conclusion === "SUCCESS",
            `Required check ${context.name} failed or did not complete successfully`,
        );
    }
    for (const required of POLICY.requiredChecks) {
        const check = contexts.nodes.find(
            (context) =>
                context.__typename === "CheckRun" &&
                context.name === required.context &&
                context.checkSuite?.app?.databaseId === required.appId,
        );
        assertPolicy(check?.isRequired === true, `Expected check ${required.context} is not a required check`);
    }
}

async function getProtectedPullRequestState(api, pullRequestNumber) {
    const [owner, repository] = POLICY.repository.split("/");
    const result = await api.graphql(
        `query ProtectedPullRequest($owner: String!, $repository: String!, $number: Int!) {
            repository(owner: $owner, name: $repository) {
                pullRequest(number: $number) {
                    headRefOid
                    isDraft
                    mergeable
                    mergeStateStatus
                    mergeQueue { id }
                    reviewDecision
                    reviews(last: 100) {
                        totalCount
                        nodes {
                            state
                            author { __typename login }
                            commit { oid }
                        }
                    }
                    commits(last: 1) {
                        nodes {
                            commit {
                                statusCheckRollup {
                                    contexts(first: 100) {
                                        totalCount
                                        nodes {
                                            __typename
                                            ... on CheckRun {
                                                name
                                                status
                                                conclusion
                                                isRequired(pullRequestNumber: $number)
                                                checkSuite { app { databaseId } }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }`,
        { owner, repository, number: pullRequestNumber },
    );
    return result?.repository?.pullRequest;
}

async function verifyRepositoryPreconditions(api, classification) {
    const [{ data: repository }, protectedState] = await Promise.all([
        api.json(`/repos/${POLICY.repository}`),
        getProtectedPullRequestState(api, classification.pr.number),
    ]);
    assertPolicy(repository.id === POLICY.repositoryId, "Repository identity changed");
    assertPolicy(repository.allow_auto_merge === true, "Native repository auto-merge is not enabled");
    assertPolicy(repository.allow_squash_merge === true, "Squash merge is not enabled");
    assertPolicy(repository.default_branch === POLICY.baseBranch, "Repository default branch changed");
    verifyPullRequestProtections(protectedState, classification.pr.head.sha);
}

async function enableAutoMerge(api, classification) {
    const { data: livePr } = await api.json(`/repos/${POLICY.repository}/pulls/${classification.pr.number}`);
    validateLivePullRequest(livePr);
    assertPolicy(
        livePr.head.sha === classification.pr.head.sha,
        "Pull request head changed before auto-merge mutation",
    );
    assertPolicy(livePr.commits === 1, "Pull request commit count changed before auto-merge mutation");
    assertPolicy(
        livePr.changed_files === classification.pr.changed_files,
        "Pull request file count changed before auto-merge mutation",
    );

    const state = await getAutoMergeState(api, classification.pr.number);
    if (state.autoMergeRequest && !isPolicyManagedAutoMerge(state.autoMergeRequest)) {
        reject("A human or unknown actor already enabled auto-merge; policy will not replace it");
    }
    if (isPolicyManagedAutoMerge(state.autoMergeRequest)) {
        await disablePolicyAutoMerge(api, classification.pr.number);
    }
    await api.graphql(
        `mutation EnableAutoMerge($input: EnablePullRequestAutoMergeInput!) {
            enablePullRequestAutoMerge(input: $input) { clientMutationId }
        }`,
        {
            input: {
                pullRequestId: state.id,
                expectedHeadOid: classification.pr.head.sha,
                mergeMethod: "SQUASH",
                commitHeadline: classification.pr.title,
                commitBody: POLICY.policyMarker,
            },
        },
    );
}

async function assertCurrentPolicyRevision(api) {
    const policySha = process.env.POLICY_SHA;
    const workflowSha = process.env.WORKFLOW_SHA;
    assertPolicy(SHA_PATTERN.test(policySha ?? ""), "POLICY_SHA must be a full commit SHA");
    assertPolicy(SHA_PATTERN.test(workflowSha ?? ""), "WORKFLOW_SHA must be a full commit SHA");
    assertPolicy(policySha === workflowSha, "Workflow definition and checked-out policy revision differ");
    const { data: branch } = await api.json(`/repos/${POLICY.repository}/branches/${POLICY.baseBranch}`);
    assertPolicy(branch.commit?.sha === policySha, "Policy revision is no longer the current main commit");
}

function environmentPullRequestNumber() {
    const value = process.env.PR_NUMBER;
    assertPolicy(/^\d+$/.test(value ?? ""), "PR_NUMBER must be a positive integer");
    const number = Number(value);
    assertPolicy(Number.isSafeInteger(number) && number > 0, "PR_NUMBER must be a positive integer");
    return number;
}

function environmentApi() {
    const repository = process.env.GITHUB_REPOSITORY;
    assertPolicy(repository === POLICY.repository, `Policy only supports ${POLICY.repository}`);
    return new GitHubApi(process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN, repository);
}

async function runClassify() {
    const api = environmentApi();
    const pullRequestNumber = environmentPullRequestNumber();
    const mode = readConfiguredMode();
    try {
        await assertCurrentPolicyRevision(api);
        const classification = await classifyPullRequest(api, pullRequestNumber, mode);
        writeOutput("eligible", "true");
        writeOutput("head_sha", classification.pr.head.sha);
        writeOutput("update_level", classification.level);
        writeOutput("reason", "Eligible under the native Dependabot policy");
        writeSummary([
            "## Dependabot auto-merge policy",
            "",
            `- Result: **eligible (${classification.level})**`,
            `- Mode: \`${mode}\``,
            `- Direct changes: ${classification.directChanges.length}`,
            `- Resolved changes: ${classification.lockChanges.length}`,
            `- Head: \`${classification.pr.head.sha}\``,
        ]);
    } catch (error) {
        writeOutput("eligible", "false");
        writeOutput("head_sha", "");
        writeOutput("update_level", "manual");
        const reason = error instanceof PolicyRejection ? error.message : "Policy evaluation failed unexpectedly";
        writeOutput("reason", reason);
        writeSummary([
            "## Dependabot auto-merge policy",
            "",
            "- Result: **manual review**",
            `- Reason: ${escapeMarkdown(reason)}`,
            `- Mode: \`${mode}\``,
        ]);
        if (!(error instanceof PolicyRejection)) {
            throw error;
        }
    }
}

async function runMode() {
    const api = environmentApi();
    await assertCurrentPolicyRevision(api);
    const mode = readConfiguredMode();
    writeOutput("mode", mode);
    writeSummary(["## Dependabot auto-merge mode", "", `- Mode: \`${mode}\``]);
}

async function runDisarm() {
    const api = environmentApi();
    const pullRequestNumber = environmentPullRequestNumber();
    await assertCurrentPolicyRevision(api);
    const { data: pr } = await api.json(`/repos/${POLICY.repository}/pulls/${pullRequestNumber}`);
    assertPolicy(
        pr.user?.id === POLICY.dependabot.id && pr.head?.repo?.id === POLICY.repositoryId,
        "Not a same-repository Dependabot pull request",
    );

    if (process.env.EVENT_ACTION === "auto_merge_enabled") {
        const state = await getAutoMergeState(api, pullRequestNumber);
        const managed = isPolicyManagedAutoMerge(state.autoMergeRequest);
        writeOutput("audit_only", "true");
        writeSummary([
            "## Dependabot auto-merge audit",
            "",
            `- Existing request: **${managed ? "policy-managed" : "human or unknown"}**`,
            "- Action: audit only; no auto-merge state was changed",
        ]);
        return;
    }

    const disabled = await disablePolicyAutoMerge(api, pullRequestNumber);
    writeOutput("audit_only", "false");
    writeSummary([
        "## Dependabot auto-merge disarm",
        "",
        `- Prior policy request disabled: **${disabled ? "yes" : "no"}**`,
    ]);
}

async function cleanupAfterFailedClassification(api, pullRequestNumber, reason) {
    const disabled = await disablePolicyAutoMerge(api, pullRequestNumber);
    writeSummary([
        "## Dependabot auto-merge apply",
        "",
        "- Result: **no auto-merge request created**",
        `- Reason: ${escapeMarkdown(reason)}`,
        `- Stale policy request disabled: **${disabled ? "yes" : "no"}**`,
    ]);
}

async function runApply() {
    const api = environmentApi();
    const pullRequestNumber = environmentPullRequestNumber();
    const mode = readConfiguredMode();
    assertPolicy(isActiveMode(mode), "Apply requires patch or minor mode");

    if (process.env.PRIOR_CLASSIFY_RESULT !== "success" || process.env.PRIOR_ELIGIBLE !== "true") {
        writeOutput("request_enabled", "false");
        await cleanupAfterFailedClassification(api, pullRequestNumber, "Read-only classification did not succeed");
        return;
    }

    let classification;
    try {
        classification = await classifyPullRequest(api, pullRequestNumber, mode);
        assertPolicy(
            classification.pr.head.sha === process.env.PRIOR_HEAD_SHA,
            "Pull request head changed after read-only classification",
        );
        await verifyRepositoryPreconditions(api, classification);
        await assertCurrentPolicyRevision(api);
        await enableAutoMerge(api, classification);
        writeOutput("request_enabled", "true");
    } catch (error) {
        if (error instanceof PolicyRejection) {
            writeOutput("request_enabled", "false");
            await cleanupAfterFailedClassification(api, pullRequestNumber, error.message);
            return;
        }
        writeOutput("request_enabled", "false");
        await disablePolicyAutoMerge(api, pullRequestNumber);
        throw error;
    }

    writeSummary([
        "## Dependabot auto-merge apply",
        "",
        "- Result: **native auto-merge enabled**",
        `- Mode: \`${mode}\``,
        `- Update level: \`${classification.level}\``,
        `- Head: \`${classification.pr.head.sha}\``,
        "- Human approval and every required repository protection still apply",
    ]);
}

async function runSweep() {
    const api = environmentApi();
    await assertCurrentPolicyRevision(api);
    const mode = readConfiguredMode();
    assertPolicy(mode === "off", "Global sweep requires policy mode off");

    const currentRunId = Number(process.env.GITHUB_RUN_ID);
    assertPolicy(Number.isSafeInteger(currentRunId) && currentRunId > 0, "GITHUB_RUN_ID must be a positive integer");
    const runIds = new Set();
    for (const status of ["queued", "in_progress"]) {
        const { data } = await api.json(
            `/repos/${POLICY.repository}/actions/workflows/dependabot-automerge-policy.yml/runs?status=${status}&per_page=100`,
        );
        assertPolicy(
            Number.isInteger(data?.total_count) && data.total_count <= 100 && Array.isArray(data.workflow_runs),
            "Active policy workflow run query is incomplete",
        );
        for (const run of data.workflow_runs) {
            if (run.id !== currentRunId) {
                runIds.add(run.id);
            }
        }
    }
    for (const runId of runIds) {
        try {
            await api.request(`/repos/${POLICY.repository}/actions/runs/${runId}/cancel`, { method: "POST" });
        } catch (error) {
            if (!(error instanceof GitHubApiError && error.status === 409)) {
                throw error;
            }
        }
    }
    for (let attempt = 0; runIds.size > 0 && attempt < 30; attempt += 1) {
        for (const runId of [...runIds]) {
            const { data: run } = await api.json(`/repos/${POLICY.repository}/actions/runs/${runId}`);
            if (run.status === "completed") {
                runIds.delete(runId);
            }
        }
        if (runIds.size > 0) {
            await new Promise((resolve) => setTimeout(resolve, 2000));
        }
    }
    assertPolicy(runIds.size === 0, "Timed out waiting for active policy runs to stop");

    const pulls = await api.paginate(
        `/repos/${POLICY.repository}/pulls?state=open&per_page=100&sort=created&direction=asc`,
        500,
    );
    let disabled = 0;
    for (const pr of pulls) {
        if (pr.user?.id !== POLICY.dependabot.id || pr.head?.repo?.id !== POLICY.repositoryId) {
            continue;
        }
        if (await disablePolicyAutoMerge(api, pr.number)) {
            disabled += 1;
        }
    }

    let remaining = 0;
    for (const pr of pulls) {
        if (pr.user?.id !== POLICY.dependabot.id || pr.head?.repo?.id !== POLICY.repositoryId) {
            continue;
        }
        const state = await getAutoMergeState(api, pr.number);
        if (isPolicyManagedAutoMerge(state.autoMergeRequest)) {
            remaining += 1;
        }
    }
    assertPolicy(remaining === 0, `${remaining} policy-managed auto-merge requests remain after sweep`);
    writeSummary([
        "## Dependabot auto-merge rollback sweep",
        "",
        `- Requests disabled: **${disabled}**`,
        "- Requests remaining: **0**",
    ]);
}

async function main() {
    const action = process.argv[2];
    if (action === "mode") {
        await runMode();
        return;
    }
    if (action === "classify") {
        await runClassify();
        return;
    }
    if (action === "disarm") {
        await runDisarm();
        return;
    }
    if (action === "apply") {
        await runApply();
        return;
    }
    if (action === "sweep") {
        await runSweep();
        return;
    }
    throw new Error("Usage: node scripts/dependabot-automerge-policy.js <mode|classify|disarm|apply|sweep>");
}

if (require.main === module) {
    main().catch((error) => {
        console.error(error instanceof PolicyRejection ? error.message : "Dependabot policy execution failed");
        process.exitCode = 1;
    });
}

module.exports = {
    POLICY,
    PolicyRejection,
    classifyDependencyState,
    classifyVersionChange,
    compareLockfiles,
    compareManifests,
    crossCheckDependencyDiff,
    isPolicyManagedAutoMerge,
    normaliseMode,
    parseRequirement,
    parseStrictVersion,
    readConfiguredMode,
    validateLegacyLockfile,
    verifyPullRequestProtections,
};
