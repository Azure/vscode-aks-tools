import * as assert from "assert";
import * as sinon from "sinon";
import * as vscode from "vscode";
import metadata from "../../../package.json";
import * as downloads from "../../commands/utils/helper/binaryDownloadHelper";
import {
    getAKSMCPServerBinaryPath,
    getMCPServerDownloadUrl,
} from "../../commands/utils/helper/mcpServerDownloadHelper";

describe("AKS MCP Server download", () => {
    afterEach(() => sinon.restore());

    it("builds an Azure/aks-mcp URL for a valid release tag", () => {
        assert.deepStrictEqual(getMCPServerDownloadUrl("v0.0.19", "aks-mcp-linux-amd64"), {
            succeeded: true,
            result: "https://github.com/Azure/aks-mcp/releases/download/v0.0.19/aks-mcp-linux-amd64",
        });
    });

    it("accepts prerelease tags without weakening the URL boundary", () => {
        assert.deepStrictEqual(getMCPServerDownloadUrl("v1.2.3-rc.1+build.5", "aks-mcp-linux-amd64"), {
            succeeded: true,
            result: "https://github.com/Azure/aks-mcp/releases/download/v1.2.3-rc.1+build.5/aks-mcp-linux-amd64",
        });
    });

    it("rejects values that URL parsing could reinterpret", () => {
        for (const releaseTag of [
            "../../../../attacker/repo/releases/download/v1.0.0",
            "%2e%2e/%2e%2e/%2e%2e/%2e%2e/attacker/repo/releases/download/v1.0.0",
            "..\\..\\..\\..\\attacker\\repo\\releases\\download\\v1.0.0",
            "v1.2.3?asset=other",
            "v1.2.3#fragment",
            "https://example.com/v1.2.3",
            "v1.2.3/other",
            "latest",
            "1.2.3",
            " v1.2.3",
        ]) {
            assert.strictEqual(getMCPServerDownloadUrl(releaseTag, "aks-mcp-linux-amd64").succeeded, false, releaseTag);
        }
    });

    it("rejects an unsafe workspace tag before calling the shared downloader", async () => {
        const config = {
            get: () => "%2e%2e/%2e%2e/%2e%2e/%2e%2e/attacker/repo/releases/download/v1.0.0",
        } as unknown as vscode.WorkspaceConfiguration;
        sinon.stub(vscode.workspace, "getConfiguration").returns(config);
        const getToolBinaryPath = sinon.stub(downloads, "getToolBinaryPath");

        const result = await getAKSMCPServerBinaryPath();

        assert.deepStrictEqual(result, {
            succeeded: false,
            error: "AKS MCP Server release tag must be a v-prefixed semantic version.",
        });
        sinon.assert.notCalled(getToolBinaryPath);
    });

    it("restricts the executable release tag in untrusted workspaces", () => {
        assert.strictEqual(metadata.capabilities.untrustedWorkspaces.supported, "limited");
        assert.deepStrictEqual(metadata.capabilities.untrustedWorkspaces.restrictedConfigurations, [
            "aks.aksmcpserver.releaseTag",
        ]);
    });
});
