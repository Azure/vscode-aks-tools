import * as vscode from "vscode";
import * as os from "os";
import path from "path";
import * as semver from "semver";
import { getMCPServerConfig } from "../config";
import { Errorable, failed, getErrorMessage } from "../errorable";
import { getToolBinaryPath } from "./binaryDownloadHelper";

const mcpReleaseBaseUrl = "https://github.com/Azure/aks-mcp/releases/download/";

export function getMCPServerDownloadUrl(releaseTag: string, archiveFilename: string): Errorable<string> {
    const parsedTag = semver.parse(releaseTag, { loose: false });
    const canonicalTag = parsedTag
        ? `v${parsedTag.version}${parsedTag.build.length > 0 ? `+${parsedTag.build.join(".")}` : ""}`
        : undefined;
    if (releaseTag !== canonicalTag) {
        return { succeeded: false, error: "AKS MCP Server release tag must be a v-prefixed semantic version." };
    }

    const downloadUrl = new URL(`${releaseTag}/${archiveFilename}`, mcpReleaseBaseUrl);
    const expectedPath = `/Azure/aks-mcp/releases/download/${releaseTag}/${archiveFilename}`;
    if (downloadUrl.origin !== "https://github.com" || downloadUrl.pathname !== expectedPath) {
        return { succeeded: false, error: "AKS MCP Server release URL is invalid." };
    }

    return { succeeded: true, result: downloadUrl.href };
}

export async function getMCPServerReleaseSha256(
    releaseTag: string,
    archiveFilename: string,
    downloadUrl: string,
): Promise<Errorable<string>> {
    const releaseApiUrl = `https://api.github.com/repos/Azure/aks-mcp/releases/tags/${encodeURIComponent(releaseTag)}`;

    try {
        const response = await fetch(releaseApiUrl, {
            redirect: "error",
            headers: {
                Accept: "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
            },
        });
        if (!response.ok) {
            return {
                succeeded: false,
                error: `Failed to read AKS MCP Server release metadata (HTTP ${response.status}).`,
            };
        }

        const release: unknown = await response.json();
        if (
            typeof release !== "object" ||
            release === null ||
            !("assets" in release) ||
            !Array.isArray(release.assets)
        ) {
            return { succeeded: false, error: "AKS MCP Server release metadata is invalid." };
        }
        if (!("tag_name" in release) || release.tag_name !== releaseTag) {
            return { succeeded: false, error: "AKS MCP Server release metadata has an unexpected tag." };
        }

        const matchingAssets = release.assets.filter(
            (value): value is Record<string, unknown> =>
                typeof value === "object" && value !== null && value.name === archiveFilename,
        );
        if (matchingAssets.length !== 1 || matchingAssets[0].browser_download_url !== downloadUrl) {
            return { succeeded: false, error: `AKS MCP Server release does not contain ${archiveFilename}.` };
        }
        const asset = matchingAssets[0];
        if (typeof asset.digest !== "string" || !/^sha256:[a-f0-9]{64}$/i.test(asset.digest)) {
            return {
                succeeded: false,
                error: `AKS MCP Server release does not publish a SHA-256 digest for ${archiveFilename}.`,
            };
        }

        return { succeeded: true, result: asset.digest.substring("sha256:".length).toLowerCase() };
    } catch (error) {
        return { succeeded: false, error: `Failed to read AKS MCP Server release metadata: ${getErrorMessage(error)}` };
    }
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
