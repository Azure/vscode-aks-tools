import * as download from "../download/download";
import * as os from "os";
import * as fs from "fs";
import { moveFile } from "move-file";
import { Errorable, failed } from "../errorable";
import path from "path";
import { Readable, Writable } from "stream";
import { pipeline } from "stream/promises";
import * as tar from "tar-v8";
import * as yauzl from "yauzl";
import { createGunzip } from "zlib";
import { longRunning } from "../host";
import { createHash } from "crypto";

const maximumTarEntries = 10_000;
const maximumTarContentBytes = 512 * 1024 * 1024;
const maximumBinaryBytes = 512 * 1024 * 1024;
const maximumArchiveBytes = 128 * 1024 * 1024;
const safeVersionSegment = /^[A-Za-z0-9._+-]*[A-Za-z0-9_+-]$/;

function getToolBaseInstallFolder(toolName: string): string {
    return path.join(os.homedir(), ".vs-kubernetes", "tools", toolName);
}

export function isValidToolVersion(version: string): boolean {
    const segments = version.split("/");
    return (
        version.length > 0 &&
        segments.every((segment) => segment !== "." && segment !== ".." && safeVersionSegment.test(segment))
    );
}

function getToolBinaryFolder(toolName: string, version: string): Errorable<string> {
    // Callers also interpolate this value into a URL. The per-segment allowlist
    // blocks both filesystem traversal and URL-normalized encoded dot segments.
    if (!isValidToolVersion(version)) {
        return { succeeded: false, error: `Invalid version for ${toolName}.` };
    }

    const baseFolder = path.resolve(getToolBaseInstallFolder(toolName));
    const binaryFolder = path.resolve(baseFolder, ...version.split("/"));
    const relativeFolder = path.relative(baseFolder, binaryFolder);
    if (relativeFolder === "" || relativeFolder === ".." || relativeFolder.startsWith(`..${path.sep}`)) {
        return { succeeded: false, error: `Invalid version for ${toolName}.` };
    }

    return { succeeded: true, result: binaryFolder };
}

function getToolDownloadFolder(toolName: string): string {
    return path.join(getToolBaseInstallFolder(toolName), "download");
}

type CommonDownloadSpec = {
    downloadUrl: string;
};

export type BinaryDownloadSpec = CommonDownloadSpec & {
    isCompressed: false;
    expectedSha256?: string;
};

export type ArchiveDownloadSpec = CommonDownloadSpec & {
    isCompressed: true;
    pathToBinaryInArchive: string;
};

export type DownloadSpec = BinaryDownloadSpec | ArchiveDownloadSpec;

function isArchive(downloadSpec: DownloadSpec): downloadSpec is ArchiveDownloadSpec {
    return downloadSpec.isCompressed;
}

export async function fileMatchesSha256(filePath: string, expectedSha256: string): Promise<boolean> {
    if (!/^[a-f0-9]{64}$/i.test(expectedSha256)) {
        throw new Error("Expected SHA-256 digest is invalid.");
    }

    const hash = createHash("sha256");
    await pipeline(fs.createReadStream(filePath), hash);
    return hash.digest("hex") === expectedSha256.toLowerCase();
}

/**
 * Archive entry paths are always '/'-separated, but `pathToBinaryInArchive` is
 * built with `path.join`, which yields '\' on Windows. Compare in one form.
 */
function toArchiveEntryPath(filePath: string): string {
    return filePath.split(path.sep).join("/").replace(/^\.\//, "");
}

/**
 * Extracts a single known entry from a zip, streaming it straight to `destPath`.
 *
 * Only the entry we asked for is written, and it is written to a path we
 * computed ourselves, so a malicious archive cannot direct a write elsewhere
 * (the Zip Slip / hardlink class of bug).
 */
function extractFileFromZip(archivePath: string, entryPath: string, destPath: string): Promise<void> {
    const wantedEntry = toArchiveEntryPath(entryPath);

    return new Promise((resolve, reject) => {
        yauzl.open(archivePath, { lazyEntries: true }, (openError, zipFile) => {
            if (openError || !zipFile) {
                reject(openError ?? new Error("Failed to open archive."));
                return;
            }

            // Settle exactly once, always closing the archive first. An open handle
            // leaks a file descriptor and, on Windows, blocks the caller from
            // deleting the archive afterwards.
            let settled = false;
            const finish = (error?: Error) => {
                if (settled) {
                    return;
                }
                settled = true;
                try {
                    zipFile.close();
                } catch {
                    // Already closed, or never fully opened; nothing to release.
                }
                if (error) {
                    reject(error);
                } else {
                    resolve();
                }
            };

            zipFile.on("error", finish);

            zipFile.on("entry", (entry: yauzl.Entry) => {
                if (toArchiveEntryPath(entry.fileName) !== wantedEntry) {
                    zipFile.readEntry();
                    return;
                }

                // First match wins: we stop requesting entries, so a duplicate name
                // later in the archive is never read.
                zipFile.openReadStream(entry, (streamError, readStream) => {
                    if (streamError || !readStream) {
                        finish(streamError ?? new Error(`Failed to read ${wantedEntry} from archive.`));
                        return;
                    }

                    pipeline(readStream, fs.createWriteStream(destPath)).then(() => finish(), finish);
                });
            });

            // Only reached when no entry matched, since a match stops the iteration.
            zipFile.on("end", () => finish(new Error(`Archive does not contain an entry named ${wantedEntry}.`)));

            zipFile.readEntry();
        });
    });
}

function getMaximumDecompressionRatio(archiveSize: number): number {
    return Math.max(1, Math.min(100, Math.floor(maximumTarContentBytes / archiveSize)));
}

async function validateGzipArchive(archive: Buffer, maximumDecompressionRatio: number): Promise<void> {
    let decompressedBytes = 0;
    const maximumDecompressedBytes = Math.min(maximumTarContentBytes, archive.byteLength * maximumDecompressionRatio);
    const gunzip = createGunzip();

    await pipeline(
        Readable.from([archive]),
        gunzip,
        new Writable({
            write(chunk, _encoding, callback) {
                decompressedBytes += chunk.byteLength;
                callback(
                    decompressedBytes > maximumDecompressedBytes
                        ? new Error("Archive exceeds the decompression ratio or size limit.")
                        : undefined,
                );
            },
        }),
    );

    if (gunzip.bytesWritten !== archive.byteLength) {
        throw new Error("Archive contains data after the gzip stream.");
    }
    if (decompressedBytes % 512 !== 0) {
        throw new Error("Archive ends with a partial tar block.");
    }
}

async function readArchiveSnapshot(archivePath: string): Promise<Buffer> {
    const archiveFile = await fs.promises.open(archivePath, "r");

    try {
        const initialSize = (await archiveFile.stat()).size;
        if (initialSize > maximumArchiveBytes) {
            throw new Error("Archive exceeds the compressed size limit.");
        }

        const archive = Buffer.allocUnsafe(initialSize);
        let offset = 0;
        while (offset < archive.byteLength) {
            const { bytesRead } = await archiveFile.read(archive, offset, archive.byteLength - offset, offset);
            if (bytesRead === 0) {
                throw new Error("Archive changed while it was being read.");
            }
            offset += bytesRead;
        }

        if ((await archiveFile.stat()).size !== initialSize) {
            throw new Error("Archive changed while it was being read.");
        }
        return archive;
    } finally {
        await archiveFile.close();
    }
}

/**
 * Extracts a single known entry from a gzipped tarball. Same guarantee as
 * `extractFileFromZip`: one entry, written only to `destPath`.
 */
export async function extractFileFromTarball(archivePath: string, entryPath: string, destPath: string): Promise<void> {
    const wantedEntry = toArchiveEntryPath(entryPath);
    let extracted = false;
    let entryCount = 0;
    let totalContentBytes = 0;
    const archive = await readArchiveSnapshot(archivePath);
    const maximumDecompressionRatio = getMaximumDecompressionRatio(archive.byteLength);

    // tar stops at its end marker, which can occur before gzip validates its
    // trailer. Drain the bounded gzip stream through EOF before writing anything.
    await validateGzipArchive(archive, maximumDecompressionRatio);

    await tar.list({
        input: archive,
        file: archivePath,
        maxDecompressionRatio: maximumDecompressionRatio,
        strict: true,
        filter: (_entryPath, entry) => {
            entryCount += 1;
            totalContentBytes += entry.size;
            if (entryCount > maximumTarEntries || totalContentBytes > maximumTarContentBytes) {
                throw new Error("Archive exceeds the extraction safety limits.");
            }
            return true;
        },
        onEntry: async (entry) => {
            if (extracted || toArchiveEntryPath(entry.path) !== wantedEntry) {
                return;
            }
            if (!new Set(["File", "OldFile", "ContiguousFile"]).has(entry.type)) {
                throw new Error(`Archive entry ${wantedEntry} is not a regular file.`);
            }
            if (entry.size > maximumBinaryBytes) {
                throw new Error(`Archive entry ${wantedEntry} exceeds the binary size limit.`);
            }

            extracted = true;
            await pipeline(entry.body, fs.createWriteStream(destPath));
        },
    });

    if (!extracted) {
        throw new Error(`Archive does not contain an entry named ${wantedEntry}.`);
    }
}

async function extractBinaryFromArchive(archivePath: string, entryPath: string, destPath: string): Promise<void> {
    const lowerCaseArchivePath = archivePath.toLowerCase();

    if (lowerCaseArchivePath.endsWith(".zip")) {
        await extractFileFromZip(archivePath, entryPath, destPath);
        return;
    }

    if (lowerCaseArchivePath.endsWith(".tar.gz") || lowerCaseArchivePath.endsWith(".tgz")) {
        await extractFileFromTarball(archivePath, entryPath, destPath);
        return;
    }

    throw new Error(`Unsupported archive format: ${path.basename(archivePath)}. Expected .zip, .tar.gz or .tgz.`);
}

export async function getToolBinaryPath(
    toolName: string,
    version: string,
    binaryFilename: string,
    downloadSpec: DownloadSpec,
): Promise<Errorable<string>> {
    const binaryFolderResult = getToolBinaryFolder(toolName, version);
    if (failed(binaryFolderResult)) {
        return binaryFolderResult;
    }

    const binaryFolder = binaryFolderResult.result;
    const binaryFilePath = path.join(binaryFolder, binaryFilename);
    const expectedSha256 = isArchive(downloadSpec) ? undefined : downloadSpec.expectedSha256;

    if (fs.existsSync(binaryFilePath)) {
        if (!expectedSha256) {
            return { succeeded: true, result: binaryFilePath };
        }

        try {
            if (await fileMatchesSha256(binaryFilePath, expectedSha256)) {
                return { succeeded: true, result: binaryFilePath };
            }
            fs.rmSync(binaryFilePath, { force: true });
        } catch (error) {
            return { succeeded: false, error: `Failed to verify cached ${toolName} binary: ${error}` };
        }
    }

    return await longRunning(`Downloading ${toolName} to ${binaryFilePath}.`, () =>
        downloadTool(toolName, binaryFolder, binaryFilePath, downloadSpec),
    );
}

async function downloadTool(
    toolName: string,
    binaryFolder: string,
    binaryFilePath: string,
    downloadSpec: DownloadSpec,
): Promise<Errorable<string>> {
    const downloadFileName = downloadSpec.downloadUrl.substring(downloadSpec.downloadUrl.lastIndexOf("/") + 1);
    const downloadFolder = getToolDownloadFolder(toolName);
    const downloadFilePath = path.join(downloadFolder, downloadFileName);

    const downloadResult = await download.once(downloadSpec.downloadUrl, downloadFilePath);
    if (failed(downloadResult)) {
        return {
            succeeded: false,
            error: `Failed to download binary from ${downloadSpec.downloadUrl}: ${downloadResult.error}`,
        };
    }

    if (!isArchive(downloadSpec) && downloadSpec.expectedSha256) {
        try {
            if (!(await fileMatchesSha256(downloadFilePath, downloadSpec.expectedSha256))) {
                fs.rmSync(downloadFilePath, { force: true });
                download.clear(downloadFilePath);
                return {
                    succeeded: false,
                    error: `Downloaded ${toolName} binary failed SHA-256 verification.`,
                };
            }
        } catch (error) {
            fs.rmSync(downloadFilePath, { force: true });
            download.clear(downloadFilePath);
            return { succeeded: false, error: `Failed to verify downloaded ${toolName} binary: ${error}` };
        }
    }

    if (isArchive(downloadSpec)) {
        // Extract to a temporary path alongside the destination and rename only on
        // success, so a failed extraction can't leave a truncated binary at
        // `binaryFilePath` for the `existsSync` check above to find next time.
        fs.mkdirSync(binaryFolder, { recursive: true });
        const partialFilePath = `${binaryFilePath}.partial`;

        try {
            await extractBinaryFromArchive(downloadFilePath, downloadSpec.pathToBinaryInArchive, partialFilePath);
            fs.renameSync(partialFilePath, binaryFilePath);
        } catch (error) {
            fs.rmSync(partialFilePath, { force: true });
            return {
                succeeded: false,
                error: `Failed to extract ${downloadSpec.pathToBinaryInArchive} from ${downloadFilePath}: ${error}`,
            };
        } finally {
            // Remove the archive whether or not extraction succeeded, and drop the
            // download-once marker along with it. `download.once()` keeps an
            // in-memory Completed flag per destination: deleting the file while that
            // flag stands would make every retry skip the download and then fail on
            // the missing archive, for the lifetime of the window.
            fs.rmSync(downloadFilePath, { force: true });
            download.clear(downloadFilePath);
        }
    } else {
        await moveFile(downloadFilePath, binaryFilePath);
    }

    // Avoid `download.once()` thinking that the downloaded file is already downloaded the next time.
    // If there's any failure after this, we *want* it to be downloaded again.
    download.clear(downloadFilePath);

    // If linux check -- make chmod 0755
    fs.chmodSync(path.join(binaryFilePath), "0755");
    return { succeeded: true, result: binaryFilePath };
}
