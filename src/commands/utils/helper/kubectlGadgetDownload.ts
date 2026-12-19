import * as vscode from "vscode";
import * as os from "os";
import { getKubectlGadgetConfig } from "../config";
import { Errorable, failed } from "../errorable";
import { getToolBinaryPath } from "./binaryDownloadHelper";
import {
    getGitHubReleaseAssetSha256,
    getGitHubReleaseDownloadUrl,
    GitHubReleaseSource,
} from "./githubReleaseDownloadHelper";

const kubectlGadgetReleaseSource: GitHubReleaseSource = {
    owner: "inspektor-gadget",
    repository: "inspektor-gadget",
    displayName: "kubectl-gadget",
};

async function getLatestKubectlGadgetReleaseTag() {
    const kubegadgetConfig = getKubectlGadgetConfig();
    if (failed(kubegadgetConfig)) {
        vscode.window.showErrorMessage(kubegadgetConfig.error);
        return undefined;
    }

    return kubegadgetConfig.result.releaseTag;
}

export async function getKubectlGadgetBinaryPath(): Promise<Errorable<string>> {
    const releaseTag = await getLatestKubectlGadgetReleaseTag();
    if (!releaseTag) {
        return { succeeded: false, error: "Could not get latest release tag." };
    }

    const archiveFilename = getArchiveFilename(releaseTag);
    const downloadUrl = getGitHubReleaseDownloadUrl(kubectlGadgetReleaseSource, releaseTag, archiveFilename);
    if (failed(downloadUrl)) {
        return downloadUrl;
    }
    const expectedSha256 = await getGitHubReleaseAssetSha256(
        kubectlGadgetReleaseSource,
        releaseTag,
        archiveFilename,
        downloadUrl.result,
    );
    if (failed(expectedSha256)) {
        return expectedSha256;
    }
    const pathToBinaryInArchive = getBinaryFilename();

    // The plugin requires an '.exe' extension on Windows, but it doesn't have that in the archive
    // so we can't simply extract it from the path within the archive.
    const binaryFilename = getBinaryFilename();

    return await getToolBinaryPath("kubectl-gadget", releaseTag, binaryFilename, {
        downloadUrl: downloadUrl.result,
        isCompressed: true,
        pathToBinaryInArchive,
        expectedSha256: expectedSha256.result,
    });
}

function getArchiveFilename(releaseTag: string) {
    let architecture = os.arch();
    let operatingSystem = os.platform().toLocaleLowerCase();

    if (architecture === "x64") {
        architecture = "amd64" as typeof architecture;
    }

    if (operatingSystem === "win32") {
        operatingSystem = "windows";
    }

    return `kubectl-gadget-${operatingSystem}-${architecture}-${releaseTag}.tar.gz`;
}

function getBinaryFilename() {
    const operatingSystem = os.platform().toLocaleLowerCase();

    let extension = "";
    if (operatingSystem === "win32") {
        extension = ".exe";
    }

    return `kubectl-gadget${extension}`;
}
