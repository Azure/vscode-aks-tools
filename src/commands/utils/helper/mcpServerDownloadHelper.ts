import * as vscode from "vscode";
import * as os from "os";
import path from "path";
import { getMCPServerConfig } from "../config";
import { Errorable, failed } from "../errorable";
import { getToolBinaryPath } from "./binaryDownloadHelper";
import {
    getGitHubReleaseAssetSha256,
    getGitHubReleaseDownloadUrl,
    GitHubReleaseSource,
} from "./githubReleaseDownloadHelper";

const mcpReleaseSource: GitHubReleaseSource = {
    owner: "Azure",
    repository: "aks-mcp",
    displayName: "AKS MCP Server",
};

export function getMCPServerDownloadUrl(releaseTag: string, archiveFilename: string): Errorable<string> {
    return getGitHubReleaseDownloadUrl(mcpReleaseSource, releaseTag, archiveFilename);
}

export async function getMCPServerReleaseSha256(
    releaseTag: string,
    archiveFilename: string,
    downloadUrl: string,
    timeoutMs?: number,
): Promise<Errorable<string>> {
    return await getGitHubReleaseAssetSha256(mcpReleaseSource, releaseTag, archiveFilename, downloadUrl, timeoutMs);
}

async function getLatestMCPServerReleaseTag() {
    const mcpServerConfig = getMCPServerConfig();
    if (failed(mcpServerConfig)) {
        vscode.window.showErrorMessage(mcpServerConfig.error);
        return undefined;
    }

    return mcpServerConfig.result.releaseTag;
}

export async function getAKSMCPServerBinaryPath(): Promise<Errorable<string>> {
    const releaseTag = await getLatestMCPServerReleaseTag();
    if (!releaseTag) {
        return { succeeded: false, error: "Could not get latest release tag." };
    }
    // https://github.com/Azure/aks-mcp/releases/tag/v0.0.1
    // https://github.com/Azure/aks-mcp/releases/download/v0.0.1/aks-mcp-darwin-arm64
    const archiveFilename = getArchiveFilename();
    const downloadUrl = getMCPServerDownloadUrl(releaseTag, archiveFilename);
    if (failed(downloadUrl)) {
        return downloadUrl;
    }
    const expectedSha256 = await getMCPServerReleaseSha256(releaseTag, archiveFilename, downloadUrl.result);
    if (failed(expectedSha256)) {
        return expectedSha256;
    }
    const pathToBinaryInArchive = getPathToBinaryInArchive();
    const binaryFilename = path.basename(pathToBinaryInArchive);

    return await getToolBinaryPath("aks-mcp", releaseTag, binaryFilename, {
        downloadUrl: downloadUrl.result,
        isCompressed: false,
        expectedSha256: expectedSha256.result,
    });
}

function getArchiveFilename() {
    let architecture = os.arch();
    let operatingSystem = os.platform().toLocaleLowerCase();

    if (architecture === "x64") {
        architecture = "amd64" as typeof architecture;
    }

    if (operatingSystem === "win32") {
        operatingSystem = "win";
    }

    let extension = "";
    if (operatingSystem === "win") {
        operatingSystem = "windows";
        extension = ".exe";
    }

    return `aks-mcp-${operatingSystem}-${architecture}${extension}`;
}

function getPathToBinaryInArchive() {
    let architecture = os.arch();
    let operatingSystem = os.platform().toLocaleLowerCase();

    if (architecture === "x64") {
        architecture = "amd64" as typeof architecture;
    }

    let extension = "";
    if (operatingSystem === "win32") {
        operatingSystem = "windows";
        extension = ".exe";
    }

    return path.join("bin", `${operatingSystem}_${architecture}`, `aks-mcp${extension}`);
}
