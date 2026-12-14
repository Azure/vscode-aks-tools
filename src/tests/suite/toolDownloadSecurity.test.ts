import * as assert from "assert";
import * as sinon from "sinon";
import * as vscode from "vscode";
import {
    getDraftConfig,
    getKubectlGadgetConfig,
    getKubeloginConfig,
    getMCPServerConfig,
    getRetinaConfig,
} from "../../commands/utils/config";
import { validateReleaseTag, validateToolDownload } from "../../commands/utils/helper/toolDownloadSecurity";

describe("Tool download configuration security", () => {
    afterEach(() => sinon.restore());

    const readers = [getDraftConfig, getRetinaConfig, getKubeloginConfig, getKubectlGadgetConfig, getMCPServerConfig];

    it("uses only user or default release tags for every tool", () => {
        const inspection = {
            key: "releaseTag",
            defaultValue: "v1.0.0",
            globalValue: "v2.0.0" as string | undefined,
            workspaceValue: "v3.0.0",
            workspaceFolderValue: "v4.0.0",
            workspaceLanguageValue: "v5.0.0",
            workspaceFolderLanguageValue: "v6.0.0",
        };
        const config: vscode.WorkspaceConfiguration = {
            get: () => {
                throw new Error("Merged workspace configuration must not be read.");
            },
            has: () => true,
            inspect: sinon.stub().returns(inspection),
            update: async () => {},
        };
        sinon.stub(vscode.workspace, "getConfiguration").returns(config);

        for (const expected of ["v2.0.0", "v1.0.0"]) {
            for (const read of readers) {
                assert.deepStrictEqual(read(), { succeeded: true, result: { releaseTag: expected } });
            }
            inspection.globalValue = undefined;
        }
    });

    it("reports invalid user values instead of falling back to defaults", () => {
        const config: vscode.WorkspaceConfiguration = {
            get: () => {
                throw new Error("Merged workspace configuration must not be read.");
            },
            has: () => true,
            inspect: sinon.stub().returns({ globalValue: 123, defaultValue: "v1.0.0" }),
            update: async () => {},
        };
        sinon.stub(vscode.workspace, "getConfiguration").returns(config);

        for (const read of readers) {
            const result = read();
            assert.ok(!result.succeeded);
            assert.match(result.error, /releaseTag must be a single path segment/);
        }
    });

    it("accepts portable version tags and rejects path and URL syntax without I/O", () => {
        for (const value of ["v1.2.3", "v1.2.3-rc.1", "v1.2.3+build", "nightly_2026-12-10"]) {
            assert.ok(validateReleaseTag(value).succeeded);
        }
        for (const value of [
            undefined,
            null,
            123,
            "",
            ".",
            "..",
            "../v1",
            "a\\b",
            "%2e",
            "v1?q",
            "v1#f",
            "v1\n",
            "v1.",
            "a".repeat(129),
        ]) {
            assert.ok(!validateReleaseTag(value).succeeded, `Accepted invalid tag: ${String(value)}`);
        }
    });

    it("confines each tool to the official repository and the selected tag without fetching", () => {
        for (const [tool, repository] of [
            ["draft", "Azure/draft"],
            ["kubectl-retina", "microsoft/retina"],
            ["kubelogin", "Azure/kubelogin"],
            ["kubectl-gadget", "inspektor-gadget/inspektor-gadget"],
            ["aks-mcp", "Azure/aks-mcp"],
        ]) {
            const url = `https://github.com/${repository}/releases/download/v1/tool.tar.gz`;
            assert.ok(validateToolDownload(tool, "v1", url).succeeded);
            for (const invalid of [
                url.replace(repository, "other/repository"),
                url.replace("https:", "http:"),
                url.replace("github.com", "example.com"),
                url.replace("/v1/", "/v2/"),
                `${url}?query`,
                `${url}#fragment`,
                `${url}/../other`,
            ]) {
                assert.ok(!validateToolDownload(tool, "v1", invalid).succeeded);
            }
        }
    });
});
