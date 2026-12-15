import * as assert from "assert";
import * as os from "os";
import * as sinon from "sinon";
import * as vscode from "vscode";
import metadata from "../../../package.json";
import * as downloads from "../../commands/utils/helper/binaryDownloadHelper";
import {
    getAKSMCPServerBinaryPath,
    getMCPServerDownloadUrl,
    getMCPServerReleaseSha256,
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
            result: "https://github.com/Azure/aks-mcp/releases/download/v1.2.3-rc.1%2Bbuild.5/aks-mcp-linux-amd64",
        });
    });

    it("matches GitHub metadata for build-metadata release tags", async () => {
        const releaseTag = "v1.2.3-rc.1+build.5";
        const downloadUrl =
            "https://github.com/Azure/aks-mcp/releases/download/v1.2.3-rc.1%2Bbuild.5/aks-mcp-linux-amd64";
        const digest = "a".repeat(64);
        sinon.stub(globalThis, "fetch").resolves(
            new Response(
                JSON.stringify({
                    tag_name: releaseTag,
                    assets: [
                        {
                            name: "aks-mcp-linux-amd64",
                            browser_download_url: downloadUrl,
                            digest: `sha256:${digest}`,
                        },
                    ],
                }),
            ),
        );

        const result = await getMCPServerReleaseSha256(releaseTag, "aks-mcp-linux-amd64", downloadUrl);

        assert.deepStrictEqual(result, { succeeded: true, result: digest });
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

    it("reads the selected asset digest from the fixed Azure/aks-mcp release", async () => {
        const digest = "a".repeat(64);
        const downloadUrl = "https://github.com/Azure/aks-mcp/releases/download/v0.0.19/aks-mcp-linux-amd64";
        const fetchRelease = sinon.stub(globalThis, "fetch").resolves(
            new Response(
                JSON.stringify({
                    tag_name: "v0.0.19",
                    assets: [
                        {
                            name: "aks-mcp-linux-amd64",
                            browser_download_url: downloadUrl,
                            digest: `sha256:${digest}`,
                        },
                    ],
                }),
            ),
        );

        const result = await getMCPServerReleaseSha256("v0.0.19", "aks-mcp-linux-amd64", downloadUrl);

        assert.deepStrictEqual(result, { succeeded: true, result: digest });
        sinon.assert.calledOnce(fetchRelease);
        assert.strictEqual(
            fetchRelease.firstCall.args[0],
            "https://api.github.com/repos/Azure/aks-mcp/releases/tags/v0.0.19",
        );
        assert.strictEqual(fetchRelease.firstCall.args[1]?.redirect, "error");
        assert.ok(fetchRelease.firstCall.args[1]?.signal instanceof AbortSignal);
        assert.deepStrictEqual(fetchRelease.firstCall.args[1]?.headers, {
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        });
    });

    it("times out a stalled release metadata request", async () => {
        sinon.stub(globalThis, "fetch").callsFake(
            (_input, init) =>
                new Promise((_resolve, reject) => {
                    init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
                }),
        );

        const result = await getMCPServerReleaseSha256(
            "v0.0.19",
            "aks-mcp-linux-amd64",
            "https://github.com/Azure/aks-mcp/releases/download/v0.0.19/aks-mcp-linux-amd64",
            1,
        );

        assert.deepStrictEqual(result, {
            succeeded: false,
            error: "Timed out after 1 ms while reading AKS MCP Server release metadata.",
        });
    });

    it("reports GitHub API rate-limit exhaustion", async () => {
        sinon.stub(globalThis, "fetch").resolves(
            new Response("rate limited", {
                status: 403,
                headers: {
                    "x-ratelimit-remaining": "0",
                    "x-ratelimit-reset": "1893456000",
                },
            }),
        );

        const result = await getMCPServerReleaseSha256(
            "v0.0.19",
            "aks-mcp-linux-amd64",
            "https://github.com/Azure/aks-mcp/releases/download/v0.0.19/aks-mcp-linux-amd64",
        );

        assert.deepStrictEqual(result, {
            succeeded: false,
            error: "Failed to read AKS MCP Server release metadata (HTTP 403). GitHub API rate limit exhausted until 2030-01-01T00:00:00.000Z.",
        });
    });

    it("keeps rate-limit diagnostics stable for malformed reset metadata", async () => {
        const fetchRelease = sinon.stub(globalThis, "fetch");
        fetchRelease.resolves(
            new Response("rate limited", {
                status: 403,
                headers: {
                    "x-ratelimit-remaining": "0",
                    "x-ratelimit-reset": "not-a-date",
                },
            }),
        );

        const malformedReset = await getMCPServerReleaseSha256(
            "v0.0.19",
            "aks-mcp-linux-amd64",
            "https://github.com/Azure/aks-mcp/releases/download/v0.0.19/aks-mcp-linux-amd64",
        );
        assert.deepStrictEqual(malformedReset, {
            succeeded: false,
            error: "Failed to read AKS MCP Server release metadata (HTTP 403). GitHub API rate limit exhausted.",
        });

        fetchRelease.resolves(
            new Response("rate limited", {
                status: 429,
                headers: { "retry-after": "60" },
            }),
        );
        const retryAfter = await getMCPServerReleaseSha256(
            "v0.0.19",
            "aks-mcp-linux-amd64",
            "https://github.com/Azure/aks-mcp/releases/download/v0.0.19/aks-mcp-linux-amd64",
        );
        assert.deepStrictEqual(retryAfter, {
            succeeded: false,
            error: "Failed to read AKS MCP Server release metadata (HTTP 429). GitHub API rate limit exhausted; retry after 60.",
        });
    });

    it("rejects missing, malformed, or mismatched release integrity metadata", async () => {
        const downloadUrl = "https://github.com/Azure/aks-mcp/releases/download/v0.0.19/aks-mcp-linux-amd64";
        const validAsset = {
            name: "aks-mcp-linux-amd64",
            browser_download_url: downloadUrl,
            digest: `sha256:${"a".repeat(64)}`,
        };
        const invalidReleases = [
            { tag_name: "v0.0.20", assets: [validAsset] },
            { tag_name: "v0.0.19", assets: [] },
            { tag_name: "v0.0.19", assets: [{ ...validAsset, digest: undefined }] },
            { tag_name: "v0.0.19", assets: [{ ...validAsset, digest: "sha256:not-a-digest" }] },
            {
                tag_name: "v0.0.19",
                assets: [
                    {
                        ...validAsset,
                        browser_download_url:
                            "https://github.com/attacker/repo/releases/download/v1/aks-mcp-linux-amd64",
                    },
                ],
            },
            { tag_name: "v0.0.19", assets: [validAsset, validAsset] },
        ];

        const fetchRelease = sinon.stub(globalThis, "fetch");
        for (const release of invalidReleases) {
            fetchRelease.resolves(new Response(JSON.stringify(release)));
            const result = await getMCPServerReleaseSha256("v0.0.19", "aks-mcp-linux-amd64", downloadUrl);
            assert.strictEqual(result.succeeded, false);
            fetchRelease.resetBehavior();
        }
    });

    it("passes the official asset digest to the shared downloader", async () => {
        const releaseTag = "v0.0.19";
        const architecture = os.arch() === "x64" ? "amd64" : os.arch();
        const operatingSystem = os.platform() === "win32" ? "windows" : os.platform().toLocaleLowerCase();
        const extension = operatingSystem === "windows" ? ".exe" : "";
        const archiveFilename = `aks-mcp-${operatingSystem}-${architecture}${extension}`;
        const binaryFilename = `aks-mcp${extension}`;
        const downloadUrl = `https://github.com/Azure/aks-mcp/releases/download/${releaseTag}/${archiveFilename}`;
        const digest = "a".repeat(64);
        const config = { get: () => releaseTag } as unknown as vscode.WorkspaceConfiguration;
        sinon.stub(vscode.workspace, "getConfiguration").returns(config);
        sinon.stub(globalThis, "fetch").resolves(
            new Response(
                JSON.stringify({
                    tag_name: releaseTag,
                    assets: [
                        {
                            name: archiveFilename,
                            browser_download_url: downloadUrl,
                            digest: `sha256:${digest}`,
                        },
                    ],
                }),
            ),
        );
        const getToolBinaryPath = sinon
            .stub(downloads, "getToolBinaryPath")
            .resolves({ succeeded: true, result: "/trusted/aks-mcp" });

        const result = await getAKSMCPServerBinaryPath();

        assert.deepStrictEqual(result, { succeeded: true, result: "/trusted/aks-mcp" });
        sinon.assert.calledOnceWithExactly(getToolBinaryPath, "aks-mcp", releaseTag, binaryFilename, {
            downloadUrl,
            isCompressed: false,
            expectedSha256: digest,
        });
    });

    it("rejects an unsafe workspace tag before calling the shared downloader", async () => {
        const config = {
            get: () => "%2e%2e/%2e%2e/%2e%2e/%2e%2e/attacker/repo/releases/download/v1.0.0",
        } as unknown as vscode.WorkspaceConfiguration;
        sinon.stub(vscode.workspace, "getConfiguration").returns(config);
        const fetchRelease = sinon.stub(globalThis, "fetch");
        const getToolBinaryPath = sinon.stub(downloads, "getToolBinaryPath");

        const result = await getAKSMCPServerBinaryPath();

        assert.deepStrictEqual(result, {
            succeeded: false,
            error: "AKS MCP Server release tag must be a v-prefixed semantic version.",
        });
        sinon.assert.notCalled(fetchRelease);
        sinon.assert.notCalled(getToolBinaryPath);
    });

    it("restricts the executable release tag in untrusted workspaces", () => {
        assert.strictEqual(metadata.capabilities.untrustedWorkspaces.supported, "limited");
        assert.ok(
            metadata.capabilities.untrustedWorkspaces.restrictedConfigurations.includes("aks.aksmcpserver.releaseTag"),
        );
    });
});
