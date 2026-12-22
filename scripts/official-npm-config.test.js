"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { load } = require("js-yaml");

const pipeline = load(readFileSync(".azurepipelines/1es-pipeline.yml", "utf8"));
const job = pipeline.extends.parameters.stages[0].jobs[0];

describe("official npm restore", () => {
    it("exercises both locked restores through the official proxy on pull requests", () => {
        const workflow = load(readFileSync(".github/workflows/build.yml", "utf8"));
        assert.ok(workflow.on.pull_request.branches.includes("main"));
        const proxy = workflow.jobs["proxy-restore"];
        assert.deepEqual(proxy.permissions, { contents: "read" });
        assert.equal(proxy.env.NPM_CONFIG_REGISTRY, job.variables.NPM_CONFIG_REGISTRY);
        assert.equal(proxy.env.NPM_CONFIG_REPLACE_REGISTRY_HOST, job.variables.NPM_CONFIG_REPLACE_REGISTRY_HOST);
        assert.equal(proxy.env.NPM_CONFIG_LEGACY_PEER_DEPS, "false");
        assert.equal(proxy.env.NPM_CONFIG_CACHE, undefined);
        assert.ok(proxy.steps.some((step) => step.run?.includes("NPM_CONFIG_CACHE=$RUNNER_TEMP/aks-proxy-npm-cache")));
        assert.ok(!proxy.steps.some((step) => step.with?.cache));
        const checkout = proxy.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
        assert.equal(checkout.with["persist-credentials"], false);
        const harden = proxy.steps.find((step) => step.uses?.startsWith("step-security/harden-runner@"));
        assert.equal(harden.with["egress-policy"], "block");
        const endpoints = new Set(harden.with["allowed-endpoints"].trim().split(/\s+/));
        assert.deepEqual(
            endpoints,
            new Set([
                "github.com:443",
                "nodejs.org:443",
                "packagefeedproxy.microsoft.io:443",
                "*.pkgs.visualstudio.com:443",
                "*.vsblob.vsassets.io:443",
                "objects.githubusercontent.com:443",
            ]),
        );
        const restore = proxy.steps.find((step) => step.run?.includes("npm ci"));
        assert.ok(restore.run.includes("npm ci\n"));
        assert.ok(restore.run.includes("npm ci --prefix webview-ui\n"));
        assert.ok(
            restore.run.includes(
                "git diff --exit-code -- package.json package-lock.json webview-ui/package.json webview-ui/package-lock.json",
            ),
        );
        assert.doesNotMatch(restore.run, /--ignore-scripts|--legacy-peer-deps|--force/);
        assert.ok(proxy.steps.some((step) => step.run === "npm run test:lint --prefix webview-ui"));
        assert.ok(proxy.steps.some((step) => step.run === "npm run package"));
        assert.doesNotMatch(JSON.stringify(proxy), /vsce publish|GithubRelease|EsrpCodeSigning|secrets\./);
    });

    it("keeps peer validation enabled in shared installation and fuzzing", () => {
        const installer = readFileSync("scripts/install-all.js", "utf8");
        const fuzzing = readFileSync(".github/workflows/fuzzing.yml", "utf8");
        for (const text of [
            installer,
            fuzzing,
            readFileSync(".npmrc", "utf8"),
            readFileSync("webview-ui/.npmrc", "utf8"),
        ]) {
            assert.doesNotMatch(text, /legacy-peer-deps|legacy_peer_deps|--force/);
        }
        assert.ok(installer.includes('[npmCli, "install"]'));
        const workflow = load(fuzzing);
        for (const job of Object.values(workflow.jobs)) {
            const installs = job.steps.filter((step) => step.name?.startsWith("Install"));
            assert.equal(installs.length, 2);
            assert.ok(installs.every((step) => step.run.includes("npm ci")));
        }
    });

    it("uses the public proxy, locked installs and the existing bundled-package command", () => {
        assert.equal(job.variables.NPM_CONFIG_REGISTRY, "https://packagefeedproxy.microsoft.io/npm/");
        const restore = job.steps.find((step) => step.script?.includes("npm ci"));
        assert.ok(restore.script.includes("set -euo pipefail"));
        assert.ok(restore.script.includes("npm ci\n"));
        assert.ok(restore.script.includes("npm ci --prefix webview-ui\n"));
        assert.ok(!restore.script.includes("--legacy-peer-deps"));
        assert.ok(
            restore.script.includes(
                "git diff --exit-code -- package.json package-lock.json webview-ui/package.json webview-ui/package-lock.json",
            ),
        );
        const packageStep = job.steps.find((step) => step.displayName === "Package and stage VSIX");
        assert.ok(packageStep.script.includes("npm run package\n"));
        assert.equal(
            JSON.parse(readFileSync("package.json", "utf8")).scripts.package,
            "vsce package --no-dependencies",
        );
        assert.equal(
            job.steps.find((step) => step.displayName === "Sign extension manifest with ESRP").task,
            "EsrpCodeSigning@6",
        );
    });

    it("keeps publishing opt-in and uses the Marketplace service connection", () => {
        assert.equal(pipeline.parameters.find((parameter) => parameter.name === "publish").default, false);
        for (const name of ["Install Azure CLI", "Publish VSIX to Marketplace", "Create GitHub Release"]) {
            assert.equal(
                job.steps.find((step) => step.displayName === name).condition,
                "and(succeeded(), ${{ eq(parameters.publish, true) }})",
            );
        }
        const publish = job.steps.find((step) => step.displayName === "Publish VSIX to Marketplace");
        assert.equal(publish.inputs.azureSubscription, "VSCode-Marketplace-Publish");
    });
});
