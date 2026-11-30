"use strict";

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } = require("node:fs");
const { createServer } = require("node:http");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { load } = require("js-yaml");

const template = load(readFileSync(".azurepipelines/templates/npm-ci.yml", "utf8"));
const npmEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_config_/i.test(key)));

describe("official npm restore", function () {
    this.timeout(30000);
    const directories = [];

    afterEach(() => {
        for (const directory of directories.splice(0)) {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    function temporaryDirectory() {
        const directory = mkdtempSync(join(tmpdir(), "aks-npm-test-"));
        directories.push(directory);
        return directory;
    }

    function configure(registry) {
        const directory = temporaryDirectory();
        const config = join(directory, "official.npmrc");
        const env = {
            ...npmEnvironment,
            NPM_CONFIG_REGISTRY: registry,
            NPM_CONFIG_USERCONFIG: config,
        };
        const result = spawnSync("bash", ["-c", template.steps[0].bash], { env, encoding: "utf8" });
        return { config, env, result };
    }

    it("creates private settings inherited by extension and webview npm commands", () => {
        const registry = "https://pkgs.dev.azure.com/example/project/_packaging/feed/npm/registry/";
        const { config, env, result } = configure(registry);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(readFileSync(config, "utf8"), `registry=${registry}\n`);
        if (process.platform !== "win32") {
            assert.equal(statSync(config).mode & 0o777, 0o600);
        }
        const root = temporaryDirectory();
        const webview = join(root, "webview-ui");
        mkdirSync(webview);
        for (const cwd of [root, webview]) {
            const npm = spawnSync(process.execPath, [process.env.npm_execpath, "config", "get", "registry"], {
                cwd,
                env,
                encoding: "utf8",
            });
            assert.equal(npm.status, 0, npm.stderr);
            assert.equal(npm.stdout.trim(), registry);
        }
    });

    for (const registry of [
        "",
        "$(ApprovedNpmRegistry)",
        "https://registry.npmjs.org/",
        "http://pkgs.dev.azure.com/example/_packaging/feed/npm/registry/",
        "https://user:secret@pkgs.dev.azure.com/example/_packaging/feed/npm/registry/",
        "https://pkgs.dev.azure.com/example/_packaging/feed/npm/registry/?token=secret",
    ]) {
        it("rejects unsuitable configuration without exposing credentials", () => {
            const { result } = configure(registry);
            assert.notEqual(result.status, 0);
            assert.match(result.stderr, /npmRegistry/);
            assert.ok(!(result.stdout + result.stderr).includes("secret"));
        });
    }

    it("runs both locked restores through the configured registry without changing lockfiles", async () => {
        const directory = temporaryDirectory();
        const dependency = { name: "aks-feed-routing-fixture", version: "1.0.0" };
        const source = join(directory, "source");
        mkdirSync(source);
        writeFileSync(join(source, "package.json"), JSON.stringify(dependency));
        const packed = spawnSync(
            process.execPath,
            [process.env.npm_execpath, "pack", "--ignore-scripts", "--json", "--cache", join(directory, "pack-cache")],
            { cwd: source, encoding: "utf8" },
        );
        assert.equal(packed.status, 0, packed.stderr);
        const archive = readFileSync(join(source, JSON.parse(packed.stdout)[0].filename));
        const root = join(directory, "consumer");
        mkdirSync(root);
        const webview = join(root, "webview-ui");
        mkdirSync(webview);
        const lockfile = JSON.stringify({
            name: "consumer",
            version: "1.0.0",
            lockfileVersion: 3,
            packages: {
                "": { name: "consumer", version: "1.0.0", dependencies: { [dependency.name]: "1.0.0" } },
                [`node_modules/${dependency.name}`]: {
                    version: "1.0.0",
                    resolved: `https://registry.npmjs.org/${dependency.name}/-/${dependency.name}-1.0.0.tgz`,
                    integrity: `sha512-${createHash("sha512").update(archive).digest("base64")}`,
                },
            },
        });
        for (const cwd of [root, webview]) {
            writeFileSync(
                join(cwd, "package.json"),
                JSON.stringify({ name: "consumer", version: "1.0.0", dependencies: { [dependency.name]: "1.0.0" } }),
            );
            writeFileSync(join(cwd, "package-lock.json"), lockfile);
        }
        for (const args of [
            ["init", "--quiet"],
            ["add", "package.json", "package-lock.json", "webview-ui/package.json", "webview-ui/package-lock.json"],
        ]) {
            const git = spawnSync("git", args, { cwd: root, encoding: "utf8" });
            assert.equal(git.status, 0, git.stderr);
        }
        const requests = [];
        const server = createServer((request, response) => {
            requests.push(request.url);
            response.end(archive);
        });
        await new Promise((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
        });
        try {
            const config = join(directory, "empty.npmrc");
            writeFileSync(config, "");
            await new Promise((resolve, reject) => {
                const child = spawn("bash", ["-c", template.steps[2].bash], {
                    cwd: root,
                    env: {
                        ...npmEnvironment,
                        NPM_CONFIG_REGISTRY: `http://127.0.0.1:${server.address().port}/npm/registry/`,
                        NPM_CONFIG_USERCONFIG: config,
                        NPM_CONFIG_REPLACE_REGISTRY_HOST: "npmjs",
                        NPM_CONFIG_CACHE: join(directory, "cache"),
                        NPM_CONFIG_AUDIT: "false",
                        NPM_CONFIG_FUND: "false",
                    },
                });
                let output = "";
                child.stdout.on("data", (data) => (output += data));
                child.stderr.on("data", (data) => (output += data));
                child.once("error", reject);
                child.once("close", (code) => {
                    if (code === 0) resolve();
                    else reject(new Error(`Official restore failed (${code}): ${output}`));
                });
            });
            assert.ok(
                requests.includes(`/npm/registry/${dependency.name}/-/${dependency.name}-1.0.0.tgz`),
                `Unexpected registry requests: ${JSON.stringify(requests)}`,
            );
            for (const cwd of [root, webview]) {
                assert.equal(readFileSync(join(cwd, "package-lock.json"), "utf8"), lockfile);
                assert.deepEqual(
                    JSON.parse(readFileSync(join(cwd, "node_modules", dependency.name, "package.json"), "utf8")),
                    dependency,
                );
            }
        } finally {
            await new Promise((resolve, reject) => {
                server.close((error) => {
                    if (error) reject(error);
                    else resolve();
                });
            });
        }
    });
});
