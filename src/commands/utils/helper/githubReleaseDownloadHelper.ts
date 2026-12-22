import * as semver from "semver";
import { Errorable, failed, getErrorMessage } from "../errorable";

export type GitHubReleaseSource = {
    owner: string;
    repository: string;
    displayName: string;
};

const releaseMetadataTimeoutMs = 30_000;

/** Session-local pins: only validated digests survive; failed requests can be retried. */
export function createGitHubReleaseAssetSha256Cache(): typeof getGitHubReleaseAssetSha256 {
    const requests = new Map<string, Promise<Errorable<string>>>();
    return async (source, releaseTag, assetFilename, downloadUrl, timeoutMs) => {
        // Validate even on a cache hit so a different URL cannot reuse a trusted digest.
        const expectedUrl = getGitHubReleaseDownloadUrl(source, releaseTag, assetFilename);
        if (failed(expectedUrl)) {
            return expectedUrl;
        }
        if (downloadUrl !== expectedUrl.result) {
            return { succeeded: false, error: `${source.displayName} release URL is invalid.` };
        }
        const key = JSON.stringify([source.owner, source.repository, releaseTag, assetFilename]);
        const existing = requests.get(key);
        if (existing) {
            return await existing;
        }

        const request = getGitHubReleaseAssetSha256(source, releaseTag, assetFilename, downloadUrl, timeoutMs);
        requests.set(key, request);
        try {
            const result = await request;
            if (failed(result)) {
                requests.delete(key);
            }
            return result;
        } catch (error) {
            requests.delete(key);
            throw error;
        }
    };
}

function getRateLimitDetail(response: Response): string {
    const remaining = response.headers.get("x-ratelimit-remaining");
    const retryAfter = response.headers.get("retry-after");
    if (remaining !== "0" && response.status !== 429 && !retryAfter) {
        return "";
    }

    const resetHeader = response.headers.get("x-ratelimit-reset");
    const resetSeconds = resetHeader && /^\d+$/.test(resetHeader) ? Number(resetHeader) : Number.NaN;
    if (Number.isFinite(resetSeconds) && resetSeconds > 0) {
        const resetDate = new Date(resetSeconds * 1000);
        if (!Number.isNaN(resetDate.valueOf())) {
            return ` GitHub API rate limit exhausted until ${resetDate.toISOString()}.`;
        }
    }

    if (retryAfter) {
        return ` GitHub API rate limit exhausted; retry after ${retryAfter}.`;
    }

    return " GitHub API rate limit exhausted.";
}

export function getGitHubReleaseDownloadUrl(
    source: GitHubReleaseSource,
    releaseTag: string,
    assetFilename: string,
): Errorable<string> {
    const parsedTag = semver.parse(releaseTag, { loose: false });
    const canonicalTag = parsedTag
        ? `v${parsedTag.version}${parsedTag.build.length > 0 ? `+${parsedTag.build.join(".")}` : ""}`
        : undefined;
    if (releaseTag !== canonicalTag) {
        return { succeeded: false, error: `${source.displayName} release tag must be a v-prefixed semantic version.` };
    }

    const encodedReleaseTag = encodeURIComponent(releaseTag);
    const encodedAssetFilename = encodeURIComponent(assetFilename);
    const releaseBaseUrl = `https://github.com/${source.owner}/${source.repository}/releases/download/`;
    const downloadUrl = new URL(`${encodedReleaseTag}/${encodedAssetFilename}`, releaseBaseUrl);
    const expectedPath = `/${source.owner}/${source.repository}/releases/download/${encodedReleaseTag}/${encodedAssetFilename}`;
    if (downloadUrl.origin !== "https://github.com" || downloadUrl.pathname !== expectedPath) {
        return { succeeded: false, error: `${source.displayName} release URL is invalid.` };
    }

    return { succeeded: true, result: downloadUrl.href };
}

export async function getGitHubReleaseAssetSha256(
    source: GitHubReleaseSource,
    releaseTag: string,
    assetFilename: string,
    downloadUrl: string,
    timeoutMs = releaseMetadataTimeoutMs,
): Promise<Errorable<string>> {
    const expectedDownloadUrl = getGitHubReleaseDownloadUrl(source, releaseTag, assetFilename);
    if (failed(expectedDownloadUrl)) {
        return expectedDownloadUrl;
    }
    if (downloadUrl !== expectedDownloadUrl.result) {
        return { succeeded: false, error: `${source.displayName} release URL is invalid.` };
    }

    const releaseApiUrl = `https://api.github.com/repos/${source.owner}/${source.repository}/releases/tags/${encodeURIComponent(releaseTag)}`;
    const abortController = new AbortController();
    const timeout = setTimeout(() => abortController.abort(), timeoutMs);

    try {
        const response = await fetch(releaseApiUrl, {
            redirect: "error",
            signal: abortController.signal,
            headers: {
                Accept: "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
            },
        });
        if (!response.ok) {
            return {
                succeeded: false,
                error: `Failed to read ${source.displayName} release metadata (HTTP ${response.status}).${getRateLimitDetail(response)}`,
            };
        }

        const release: unknown = await response.json();
        if (
            typeof release !== "object" ||
            release === null ||
            !("assets" in release) ||
            !Array.isArray(release.assets)
        ) {
            return { succeeded: false, error: `${source.displayName} release metadata is invalid.` };
        }
        if (!("tag_name" in release) || release.tag_name !== releaseTag) {
            return { succeeded: false, error: `${source.displayName} release metadata has an unexpected tag.` };
        }

        const matchingAssets = release.assets.filter(
            (value): value is Record<string, unknown> =>
                typeof value === "object" && value !== null && value.name === assetFilename,
        );
        if (matchingAssets.length !== 1 || matchingAssets[0].browser_download_url !== downloadUrl) {
            return { succeeded: false, error: `${source.displayName} release does not contain ${assetFilename}.` };
        }
        const asset = matchingAssets[0];
        if (typeof asset.digest !== "string" || !/^sha256:[a-f0-9]{64}$/i.test(asset.digest)) {
            return {
                succeeded: false,
                error: `${source.displayName} release does not publish a SHA-256 digest for ${assetFilename}.`,
            };
        }

        return { succeeded: true, result: asset.digest.substring("sha256:".length).toLowerCase() };
    } catch (error) {
        if (abortController.signal.aborted) {
            return {
                succeeded: false,
                error: `Timed out after ${timeoutMs} ms while reading ${source.displayName} release metadata.`,
            };
        }
        return {
            succeeded: false,
            error: `Failed to read ${source.displayName} release metadata: ${getErrorMessage(error)}`,
        };
    } finally {
        clearTimeout(timeout);
    }
}
