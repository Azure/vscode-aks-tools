import * as vscode from "vscode";
import * as os from "os";
import path from "path";
import { getKubeloginConfig } from "../config";
import { Errorable, failed } from "../errorable";
import { getToolBinaryPath } from "./binaryDownloadHelper";
import {
    createGitHubReleaseAssetSha256Cache,
    getGitHubReleaseDownloadUrl,
    GitHubReleaseSource,
} from "./githubReleaseDownloadHelper";

const kubeloginReleaseSource: GitHubReleaseSource = {
    owner: "Azure",
    repository: "kubelogin",
    displayName: "kubelogin",
};

// Kubeconfig creation calls this helper for every AAD cluster operation. Pin the
// verified digest for this extension-host session, but still verify cached bytes.
const getKubeloginReleaseSha256 = createGitHubReleaseAssetSha256Cache();

async function getLatestKubeloginReleaseTag() {
    const kubeloginConfig = getKubeloginConfig();
    if (failed(kubeloginConfig)) {
        vscode.window.showErrorMessage(kubeloginConfig.error);
        return undefined;
    }

    return kubeloginConfig.result.releaseTag;
}

export async function getKubeloginBinaryPath(): Promise<Errorable<string>> {
    const releaseTag = await getLatestKubeloginReleaseTag();
    if (!releaseTag) {
        return { succeeded: false, error: "Could not get latest release tag." };
    }

    const archiveFilename = getArchiveFilename();
    const downloadUrl = getGitHubReleaseDownloadUrl(kubeloginReleaseSource, releaseTag, archiveFilename);
    if (failed(downloadUrl)) {
        return downloadUrl;
    }
    const expectedSha256 = await getKubeloginReleaseSha256(
        kubeloginReleaseSource,
        releaseTag,
        archiveFilename,
        downloadUrl.result,
    );
    if (failed(expectedSha256)) {
        return expectedSha256;
    }
    const pathToBinaryInArchive = getPathToBinaryInArchive();
    const binaryFilename = path.basename(pathToBinaryInArchive);

    return await getToolBinaryPath("kubelogin", releaseTag, binaryFilename, {
        downloadUrl: downloadUrl.result,
        isCompressed: true,
        pathToBinaryInArchive,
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

    return `kubelogin-${operatingSystem}-${architecture}.zip`;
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

    return path.join("bin", `${operatingSystem}_${architecture}`, `kubelogin${extension}`);
}
