import * as vscode from "vscode";
import * as os from "os";
import { getDraftConfig } from "../config";
import { Errorable, failed } from "../errorable";
import { getToolBinaryPath } from "./binaryDownloadHelper";
import {
    getGitHubReleaseAssetSha256,
    getGitHubReleaseDownloadUrl,
    GitHubReleaseSource,
} from "./githubReleaseDownloadHelper";

const draftReleaseSource: GitHubReleaseSource = {
    owner: "Azure",
    repository: "draft",
    displayName: "Draft",
};

async function getLatestDraftReleaseTag() {
    const draftConfig = getDraftConfig();
    if (failed(draftConfig)) {
        vscode.window.showErrorMessage(draftConfig.error);
        return undefined;
    }

    return draftConfig.result.releaseTag;
}

export async function getDraftBinaryPath(): Promise<Errorable<string>> {
    const releaseTag = await getLatestDraftReleaseTag();

    if (!releaseTag) {
        return {
            succeeded: false,
            error: `Failed to get latest release tag for downloading draft`,
        };
    }

    const downloadFileName = getDownloadFileName();
    const downloadUrl = getGitHubReleaseDownloadUrl(draftReleaseSource, releaseTag, downloadFileName);
    if (failed(downloadUrl)) {
        return downloadUrl;
    }
    const expectedSha256 = await getGitHubReleaseAssetSha256(
        draftReleaseSource,
        releaseTag,
        downloadFileName,
        downloadUrl.result,
    );
    if (failed(expectedSha256)) {
        return expectedSha256;
    }
    const executableFileName = getExecutableFileName();

    return await getToolBinaryPath("draft", releaseTag, executableFileName, {
        downloadUrl: downloadUrl.result,
        isCompressed: false,
        expectedSha256: expectedSha256.result,
    });
}

function getDownloadFileName() {
    let architecture = os.arch();
    let operatingSystem = os.platform().toLocaleLowerCase();

    if (architecture === "x64") {
        architecture = "amd64" as typeof architecture;
    }
    let draftBinaryFile = `draft-${operatingSystem}-${architecture}`;

    if (operatingSystem === "win32") {
        operatingSystem = "windows";
        // Draft release v0.0.22 the file name has exe associated with it.
        draftBinaryFile = `draft-${operatingSystem}-${architecture}.exe`;
    }

    return draftBinaryFile;
}

function getExecutableFileName() {
    const operatingSystem = os.platform().toLocaleLowerCase();
    const extension = operatingSystem === "win32" ? ".exe" : "";
    return `draft${extension}`;
}
