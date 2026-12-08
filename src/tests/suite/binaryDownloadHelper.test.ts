import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { create, WriteEntry } from "tar-v8";
import { gzipSync } from "zlib";
import { extractFileFromTarball } from "../../commands/utils/helper/binaryDownloadHelper";

describe("binary download archive extraction", () => {
    it("extracts only the first matching file from a gzipped tarball", async () => {
        const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "aks-tar-v8-"));
        const archivePath = path.join(tempDirectory, "tool.tar.gz");
        const destinationPath = path.join(tempDirectory, "extracted-tool");
        const archiveEntryPath = path.join("bin", "tool");

        try {
            await create({ file: archivePath, gzip: true }, [
                new WriteEntry({ path: "unrelated" }, "ignored"),
                new WriteEntry({ path: "bin/tool" }, "tool contents"),
                new WriteEntry({ path: "bin/tool" }, "duplicate contents"),
            ]);

            await extractFileFromTarball(archivePath, archiveEntryPath, destinationPath);

            assert.strictEqual(await fs.readFile(destinationPath, "utf8"), "tool contents");
        } finally {
            await fs.rm(tempDirectory, { recursive: true, force: true });
        }
    });

    it("rejects an archive that does not contain the requested file", async () => {
        const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "aks-tar-missing-"));
        const archivePath = path.join(tempDirectory, "tool.tar.gz");
        const destinationPath = path.join(tempDirectory, "extracted-tool");

        try {
            await create({ file: archivePath, gzip: true }, [new WriteEntry({ path: "unrelated" }, "ignored")]);

            await assert.rejects(
                extractFileFromTarball(archivePath, "bin/tool", destinationPath),
                /Archive does not contain an entry named bin\/tool/,
            );
        } finally {
            await fs.rm(tempDirectory, { recursive: true, force: true });
        }
    });

    it("rejects invalid gzip data", async () => {
        const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "aks-tar-invalid-"));
        const archivePath = path.join(tempDirectory, "tool.tar.gz");
        const destinationPath = path.join(tempDirectory, "extracted-tool");

        try {
            await fs.writeFile(archivePath, "not a gzip archive");

            await assert.rejects(extractFileFromTarball(archivePath, "bin/tool", destinationPath));
        } finally {
            await fs.rm(tempDirectory, { recursive: true, force: true });
        }
    });

    it("rejects a valid gzip containing a truncated tar entry", async () => {
        const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "aks-tar-truncated-"));
        const tarPath = path.join(tempDirectory, "tool.tar");
        const archivePath = path.join(tempDirectory, "tool.tar.gz");
        const destinationPath = path.join(tempDirectory, "extracted-tool");

        try {
            await create({ file: tarPath }, [new WriteEntry({ path: "bin/tool" }, "tool contents")]);
            const tarBytes = await fs.readFile(tarPath);
            await fs.writeFile(archivePath, gzipSync(tarBytes.subarray(0, 512 + 5)));

            await assert.rejects(extractFileFromTarball(archivePath, "bin/tool", destinationPath));
        } finally {
            await fs.rm(tempDirectory, { recursive: true, force: true });
        }
    });

    it("rejects a partial header after a complete selected entry", async () => {
        const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "aks-tar-partial-header-"));
        const tarPath = path.join(tempDirectory, "tool.tar");
        const archivePath = path.join(tempDirectory, "tool.tar.gz");
        const destinationPath = path.join(tempDirectory, "extracted-tool");

        try {
            await create({ file: tarPath }, [
                new WriteEntry({ path: "bin/tool" }, "tool contents"),
                new WriteEntry({ path: "later-entry" }, "later contents"),
            ]);
            const tarBytes = await fs.readFile(tarPath);
            const secondHeaderOffset = tarBytes.indexOf(Buffer.from("later-entry"));
            assert.ok(secondHeaderOffset > 0);
            assert.strictEqual(secondHeaderOffset % 512, 0);
            await fs.writeFile(archivePath, gzipSync(tarBytes.subarray(0, secondHeaderOffset + 100)));

            await assert.rejects(extractFileFromTarball(archivePath, "bin/tool", destinationPath), /partial tar block/);
            await assert.rejects(fs.access(destinationPath));
        } finally {
            await fs.rm(tempDirectory, { recursive: true, force: true });
        }
    });

    it("rejects gzip truncation after a complete tar payload", async () => {
        const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "aks-gzip-truncated-"));
        const archivePath = path.join(tempDirectory, "tool.tar.gz");
        const destinationPath = path.join(tempDirectory, "extracted-tool");

        try {
            await create({ file: archivePath, gzip: true }, [new WriteEntry({ path: "bin/tool" }, "tool contents")]);
            const archiveBytes = await fs.readFile(archivePath);
            await fs.writeFile(archivePath, archiveBytes.subarray(0, -4));

            await assert.rejects(extractFileFromTarball(archivePath, "bin/tool", destinationPath));
            await assert.rejects(fs.access(destinationPath));
        } finally {
            await fs.rm(tempDirectory, { recursive: true, force: true });
        }
    });

    it("rejects a hidden gzip member after zero padding", async () => {
        const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "aks-gzip-suffix-"));
        const archivePath = path.join(tempDirectory, "tool.tar.gz");
        const destinationPath = path.join(tempDirectory, "extracted-tool");

        try {
            await create({ file: archivePath, gzip: true }, [new WriteEntry({ path: "bin/tool" }, "tool contents")]);
            const archiveBytes = await fs.readFile(archivePath);
            const hiddenMember = gzipSync(Buffer.from("hidden suffix"));
            await fs.writeFile(archivePath, Buffer.concat([archiveBytes, Buffer.from([0]), hiddenMember]));

            await assert.rejects(
                extractFileFromTarball(archivePath, "bin/tool", destinationPath),
                /data after the gzip stream/,
            );
            await assert.rejects(fs.access(destinationPath));
        } finally {
            await fs.rm(tempDirectory, { recursive: true, force: true });
        }
    });

    it("rejects an archive with an excessive decompression ratio", async () => {
        const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "aks-tar-ratio-"));
        const archivePath = path.join(tempDirectory, "tool.tar.gz");
        const destinationPath = path.join(tempDirectory, "extracted-tool");

        try {
            await create({ file: archivePath, gzip: true }, [
                new WriteEntry({ path: "bin/tool" }, "tool contents"),
                new WriteEntry({ path: "unrelated" }, Buffer.alloc(2 * 1024 * 1024)),
            ]);

            await assert.rejects(
                extractFileFromTarball(archivePath, "bin/tool", destinationPath),
                /decompression ratio or size limit/,
            );
            await assert.rejects(fs.access(destinationPath));
        } finally {
            await fs.rm(tempDirectory, { recursive: true, force: true });
        }
    });

    it("rejects a matching archive entry that is not a regular file", async () => {
        const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "aks-tar-link-"));
        const archivePath = path.join(tempDirectory, "tool.tar.gz");
        const destinationPath = path.join(tempDirectory, "extracted-tool");

        try {
            await create({ file: archivePath, gzip: true }, [
                new WriteEntry({ path: "bin/tool", type: "SymbolicLink", linkpath: "../elsewhere" }),
            ]);

            await assert.rejects(
                extractFileFromTarball(archivePath, "bin/tool", destinationPath),
                /is not a regular file/,
            );
        } finally {
            await fs.rm(tempDirectory, { recursive: true, force: true });
        }
    });
});
