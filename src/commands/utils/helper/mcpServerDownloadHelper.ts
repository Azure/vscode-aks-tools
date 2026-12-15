import * as vscode from "vscode";
import * as os from "os";
import path from "path";
import * as semver from "semver";
import { getMCPServerConfig } from "../config";
import { Errorable, failed } from "../errorable";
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
    const pathToBinaryInArchive = getPathToBinaryInArchive();
    const binaryFilename = path.basename(pathToBinaryInArchive);

    return await getToolBinaryPath("aks-mcp", releaseTag, binaryFilename, {
        downloadUrl: downloadUrl.result,
        isCompressed: false,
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
