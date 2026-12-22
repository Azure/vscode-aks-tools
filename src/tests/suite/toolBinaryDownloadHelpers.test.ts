import * as assert from "assert";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";
import * as vscode from "vscode";
import * as downloads from "../../commands/utils/helper/binaryDownloadHelper";
import { getDraftBinaryPath } from "../../commands/utils/helper/draftBinaryDownload";
import { getKubectlGadgetBinaryPath } from "../../commands/utils/helper/kubectlGadgetDownload";
import { getKubeloginBinaryPath } from "../../commands/utils/helper/kubeloginDownload";
import { getRetinaBinaryPath } from "../../commands/utils/helper/retinaBinaryDownload";

describe("Tool binary downloads", () => {
    afterEach(() => sinon.restore());

    it("passes the official Draft asset digest to the shared downloader", async () => {
        const releaseTag = "v0.17.14";
        const architecture = os.arch() === "x64" ? "amd64" : os.arch();
        const operatingSystem = os.platform() === "win32" ? "windows" : os.platform().toLocaleLowerCase();
        const extension = operatingSystem === "windows" ? ".exe" : "";
        const assetFilename = `draft-${operatingSystem}-${architecture}${extension}`;
        const binaryFilename = `draft${extension}`;
        const downloadUrl = `https://github.com/Azure/draft/releases/download/${releaseTag}/${assetFilename}`;
        const digest = "a".repeat(64);
        const config = { get: () => releaseTag } as unknown as vscode.WorkspaceConfiguration;
        sinon.stub(vscode.workspace, "getConfiguration").returns(config);
        sinon.stub(globalThis, "fetch").resolves(
            new Response(
                JSON.stringify({
                    tag_name: releaseTag,
                    assets: [
                        {
                            name: assetFilename,
                            browser_download_url: downloadUrl,
                            digest: `sha256:${digest}`,
                        },
                    ],
                }),
            ),
        );
        const getToolBinaryPath = sinon
            .stub(downloads, "getToolBinaryPath")
            .resolves({ succeeded: true, result: "/trusted/draft" });

        const result = await getDraftBinaryPath();

        assert.deepStrictEqual(result, { succeeded: true, result: "/trusted/draft" });
        sinon.assert.calledOnceWithExactly(getToolBinaryPath, "draft", releaseTag, binaryFilename, {
            downloadUrl,
            isCompressed: false,
            expectedSha256: digest,
        });
    });

    it("passes the official Retina archive digest to the shared downloader", async () => {
        const releaseTag = "v1.2.2";
        const architecture = os.arch() === "x64" ? "amd64" : os.arch();
        const operatingSystem = os.platform() === "win32" ? "windows" : os.platform().toLocaleLowerCase();
        const archiveExtension = operatingSystem === "windows" ? ".zip" : ".tar.gz";
        const binaryExtension = operatingSystem === "windows" ? ".exe" : "";
        const assetFilename = `kubectl-retina-${operatingSystem}-${architecture}-${releaseTag}${archiveExtension}`;
        const archiveBinaryPath = `kubectl-retina-${operatingSystem}-${architecture}${binaryExtension}`;
        const binaryFilename = `kubectl-retina${binaryExtension}`;
        const downloadUrl = `https://github.com/microsoft/retina/releases/download/${releaseTag}/${assetFilename}`;
        const digest = "b".repeat(64);
        const config = { get: () => releaseTag } as unknown as vscode.WorkspaceConfiguration;
        sinon.stub(vscode.workspace, "getConfiguration").returns(config);
        sinon.stub(globalThis, "fetch").resolves(
            new Response(
                JSON.stringify({
                    tag_name: releaseTag,
                    assets: [
                        {
                            name: assetFilename,
                            browser_download_url: downloadUrl,
                            digest: `sha256:${digest}`,
                        },
                    ],
                }),
            ),
        );
        const getToolBinaryPath = sinon
            .stub(downloads, "getToolBinaryPath")
            .resolves({ succeeded: true, result: "/trusted/kubectl-retina" });

        const result = await getRetinaBinaryPath();

        assert.deepStrictEqual(result, { succeeded: true, result: "/trusted/kubectl-retina" });
        sinon.assert.calledOnceWithExactly(getToolBinaryPath, "kubectl-retina", releaseTag, binaryFilename, {
            downloadUrl,
            isCompressed: true,
            pathToBinaryInArchive: archiveBinaryPath,
            expectedSha256: digest,
        });
    });

    it("passes the official kubelogin archive digest to the shared downloader", async () => {
        const releaseTag = "v0.2.19";
        const architecture = os.arch() === "x64" ? "amd64" : os.arch();
        const downloadOperatingSystem = os.platform() === "win32" ? "win" : os.platform().toLocaleLowerCase();
        const archiveOperatingSystem = os.platform() === "win32" ? "windows" : os.platform().toLocaleLowerCase();
        const extension = os.platform() === "win32" ? ".exe" : "";
        const assetFilename = `kubelogin-${downloadOperatingSystem}-${architecture}.zip`;
        const archiveBinaryPath = path.join(
            "bin",
            `${archiveOperatingSystem}_${architecture}`,
            `kubelogin${extension}`,
        );
        const binaryFilename = `kubelogin${extension}`;
        const downloadUrl = `https://github.com/Azure/kubelogin/releases/download/${releaseTag}/${assetFilename}`;
        const digest = "c".repeat(64);
        const config = { get: () => releaseTag } as unknown as vscode.WorkspaceConfiguration;
        sinon.stub(vscode.workspace, "getConfiguration").returns(config);
        const fetchRelease = sinon.stub(globalThis, "fetch").resolves(
            new Response(
                JSON.stringify({
                    tag_name: releaseTag,
                    assets: [
                        {
                            name: assetFilename,
                            browser_download_url: downloadUrl,
                            digest: `sha256:${digest}`,
                        },
                    ],
                }),
            ),
        );
        const getToolBinaryPath = sinon
            .stub(downloads, "getToolBinaryPath")
            .resolves({ succeeded: true, result: "/trusted/kubelogin" });

        const result = await getKubeloginBinaryPath();

        assert.deepStrictEqual(result, { succeeded: true, result: "/trusted/kubelogin" });
        sinon.assert.calledOnceWithExactly(getToolBinaryPath, "kubelogin", releaseTag, binaryFilename, {
            downloadUrl,
            isCompressed: true,
            pathToBinaryInArchive: archiveBinaryPath,
            expectedSha256: digest,
        });
        fetchRelease.rejects(new Error("offline"));
        assert.deepStrictEqual(await getKubeloginBinaryPath(), result);
        sinon.assert.calledOnce(fetchRelease);
        // The metadata cache must not skip the downloader's cached-byte verification.
        sinon.assert.calledTwice(getToolBinaryPath);
        assert.deepStrictEqual(getToolBinaryPath.secondCall.args, getToolBinaryPath.firstCall.args);
    });

    it("passes the official kubectl-gadget archive digest to the shared downloader", async () => {
        const releaseTag = "v0.53.2";
        const architecture = os.arch() === "x64" ? "amd64" : os.arch();
        const operatingSystem = os.platform() === "win32" ? "windows" : os.platform().toLocaleLowerCase();
        const extension = operatingSystem === "windows" ? ".exe" : "";
        const assetFilename = `kubectl-gadget-${operatingSystem}-${architecture}-${releaseTag}.tar.gz`;
        const binaryFilename = `kubectl-gadget${extension}`;
        const downloadUrl = `https://github.com/inspektor-gadget/inspektor-gadget/releases/download/${releaseTag}/${assetFilename}`;
        const digest = "d".repeat(64);
        const config = { get: () => releaseTag } as unknown as vscode.WorkspaceConfiguration;
        sinon.stub(vscode.workspace, "getConfiguration").returns(config);
        sinon.stub(globalThis, "fetch").resolves(
            new Response(
                JSON.stringify({
                    tag_name: releaseTag,
                    assets: [
                        {
                            name: assetFilename,
                            browser_download_url: downloadUrl,
                            digest: `sha256:${digest}`,
                        },
                    ],
                }),
            ),
        );
        const getToolBinaryPath = sinon
            .stub(downloads, "getToolBinaryPath")
            .resolves({ succeeded: true, result: "/trusted/kubectl-gadget" });

        const result = await getKubectlGadgetBinaryPath();

        assert.deepStrictEqual(result, { succeeded: true, result: "/trusted/kubectl-gadget" });
        sinon.assert.calledOnceWithExactly(getToolBinaryPath, "kubectl-gadget", releaseTag, binaryFilename, {
            downloadUrl,
            isCompressed: true,
            pathToBinaryInArchive: binaryFilename,
            expectedSha256: digest,
        });
    });

    for (const testCase of [
        { toolName: "Draft", getBinaryPath: getDraftBinaryPath },
        { toolName: "Retina", getBinaryPath: getRetinaBinaryPath },
        { toolName: "kubelogin", getBinaryPath: getKubeloginBinaryPath },
        { toolName: "kubectl-gadget", getBinaryPath: getKubectlGadgetBinaryPath },
    ]) {
        it(`rejects an unsafe ${testCase.toolName} workspace tag before any request`, async () => {
            const config = {
                get: () => "%2e%2e/%2e%2e/%2e%2e/%2e%2e/attacker/repo/releases/download/v1.0.0",
            } as unknown as vscode.WorkspaceConfiguration;
            sinon.stub(vscode.workspace, "getConfiguration").returns(config);
            const fetchRelease = sinon.stub(globalThis, "fetch");
            const getToolBinaryPath = sinon.stub(downloads, "getToolBinaryPath");

            const result = await testCase.getBinaryPath();

            assert.deepStrictEqual(result, {
                succeeded: false,
                error: `${testCase.toolName} release tag must be a v-prefixed semantic version.`,
            });
            sinon.assert.notCalled(fetchRelease);
            sinon.assert.notCalled(getToolBinaryPath);
        });
    }

    it("fails closed when a release does not publish an asset digest", async () => {
        const releaseTag = "v0.17.14";
        const architecture = os.arch() === "x64" ? "amd64" : os.arch();
        const operatingSystem = os.platform() === "win32" ? "windows" : os.platform().toLocaleLowerCase();
        const extension = operatingSystem === "windows" ? ".exe" : "";
        const assetFilename = `draft-${operatingSystem}-${architecture}${extension}`;
        const downloadUrl = `https://github.com/Azure/draft/releases/download/${releaseTag}/${assetFilename}`;
        const config = { get: () => releaseTag } as unknown as vscode.WorkspaceConfiguration;
        sinon.stub(vscode.workspace, "getConfiguration").returns(config);
        sinon.stub(globalThis, "fetch").resolves(
            new Response(
                JSON.stringify({
                    tag_name: releaseTag,
                    assets: [{ name: assetFilename, browser_download_url: downloadUrl }],
                }),
            ),
        );
        const getToolBinaryPath = sinon.stub(downloads, "getToolBinaryPath");

        const result = await getDraftBinaryPath();

        assert.deepStrictEqual(result, {
            succeeded: false,
            error: `Draft release does not publish a SHA-256 digest for ${assetFilename}.`,
        });
        sinon.assert.notCalled(getToolBinaryPath);
    });

    it("fails cleanly when a release setting is not a string", async () => {
        const config = { get: () => 42 } as unknown as vscode.WorkspaceConfiguration;
        sinon.stub(vscode.workspace, "getConfiguration").returns(config);
        const showErrorMessage = sinon.stub(vscode.window, "showErrorMessage");
        const fetchRelease = sinon.stub(globalThis, "fetch");

        const result = await getDraftBinaryPath();

        assert.deepStrictEqual(result, {
            succeeded: false,
            error: "Failed to get latest release tag for downloading draft",
        });
        assert.strictEqual(showErrorMessage.callCount, 1);
        assert.strictEqual(
            showErrorMessage.firstCall.args[0],
            "Failed to read aks.draft configuration: releaseTag value has type: number; expected string.",
        );
        sinon.assert.notCalled(fetchRelease);
    });
});
