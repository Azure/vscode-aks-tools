import * as assert from "assert";
import * as path from "path";
import * as fs from "fs";
import fsp from "fs/promises";
import { execFileSync } from "child_process";
import * as os from "os";
import * as vscode from "vscode";
import * as sinon from "sinon";
import metadata from "../../../../package.json";
import { logger } from "../../../commands/aksContainerAssist/logger";
import {
    scanForDockerfiles,
    scanForK8sManifests,
    scanManifestsForModulePaths,
    loadGitignoreDirs,
    getEffectiveExcludedDirs,
    isExcludedModulePath,
    getK8sManifestFolder,
    resolveK8sManifestFolder,
    writeK8sManifest,
} from "../../../commands/aksContainerAssist/fileOperations";

describe("Container Assist manifest containment", () => {
    let temp: string;
    let moduleRoot: string;
    let outside: string;
    const yaml = "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: sentinel\n";
    beforeEach(() => {
        temp = fs.mkdtempSync(path.join(os.tmpdir(), "manifest-boundary-"));
        moduleRoot = path.join(temp, "module");
        outside = path.join(temp, "outside");
        fs.mkdirSync(moduleRoot);
        fs.mkdirSync(outside);
    });
    afterEach(() => {
        sinon.restore();
        fs.rmSync(temp, { recursive: true, force: true });
    });

    it("restricts the workspace setting and ignores it in Restricted Mode", () => {
        assert.ok(
            metadata.capabilities.untrustedWorkspaces.restrictedConfigurations.includes(
                "aks.containerAssist.k8sManifestFolder",
            ),
        );
        sinon.stub(vscode.workspace, "isTrusted").value(false);
        const get = sinon.stub().returns("../../outside");
        const inspect = sinon.stub().returns({ workspaceValue: "../../outside", defaultValue: "k8s" });
        sinon
            .stub(vscode.workspace, "getConfiguration")
            .returns({ get, inspect } as unknown as vscode.WorkspaceConfiguration);
        assert.strictEqual(getK8sManifestFolder(), "k8s");
        inspect.returns({ globalValue: "deploy/k8s", workspaceValue: "../../outside", defaultValue: "k8s" });
        assert.strictEqual(getK8sManifestFolder(), "deploy/k8s");
        sinon.assert.notCalled(get);
    });

    it("uses validated custom folders in trusted workspaces", async () => {
        sinon.stub(vscode.workspace, "isTrusted").value(true);
        sinon
            .stub(vscode.workspace, "getConfiguration")
            .returns({ get: () => "deploy/k8s" } as unknown as vscode.WorkspaceConfiguration);
        assert.strictEqual(await resolveK8sManifestFolder(moduleRoot), path.join(moduleRoot, "deploy", "k8s"));
    });

    it("rejects traversal, absolute and Windows-specific paths before filesystem changes", async () => {
        for (const folder of [
            "",
            " ",
            ".",
            "..",
            "../outside",
            "../../created-outside",
            "a/../../outside",
            "a/../k8s",
            "..\\outside",
            "/tmp/outside",
            "C:\\outside",
            "C:outside",
            "\\\\server\\share",
            "\\outside",
            "k8s\0x",
            "k8s:stream",
            ".. /outside",
            "deploy./k8s",
            "NUL/k8s",
        ]) {
            await assert.rejects(resolveK8sManifestFolder(moduleRoot, folder), /Invalid k8sManifestFolder/, folder);
            await assert.rejects(
                writeK8sManifest(moduleRoot, folder, "deployment.yaml", yaml),
                /Invalid k8sManifestFolder/,
                folder,
            );
            assert.deepStrictEqual((await scanManifestsForModulePaths([moduleRoot], folder)).get(moduleRoot), []);
        }
        assert.deepStrictEqual(fs.readdirSync(moduleRoot), []);
        assert.deepStrictEqual(fs.readdirSync(outside), []);
    });

    it("creates and scans safe nested folders and replaces existing manifests", async () => {
        const destination = await writeK8sManifest(moduleRoot, "deploy/k8s", "k8s/deployment.yaml", yaml);
        assert.strictEqual(destination, path.join(moduleRoot, "deploy", "k8s", "deployment.yaml"));
        assert.strictEqual(fs.readFileSync(destination, "utf8"), yaml);
        assert.deepStrictEqual((await scanManifestsForModulePaths([moduleRoot], "deploy/k8s")).get(moduleRoot), [
            destination,
        ]);
        await writeK8sManifest(moduleRoot, "deploy/k8s", "deployment.yaml", `${yaml}# updated\n`);
        assert.strictEqual(fs.readFileSync(destination, "utf8"), `${yaml}# updated\n`);
        assert.deepStrictEqual(fs.readdirSync(path.dirname(destination)), ["deployment.yaml"]);
    });

    for (const nested of [false, true]) {
        for (const dangling of [false, true]) {
            it(`rejects ${dangling ? "dangling" : "existing"} directory links, including ${nested ? "missing descendants" : "scan roots"}`, async () => {
                const target = dangling ? path.join(outside, "missing") : outside;
                fs.symlinkSync(
                    target,
                    path.join(moduleRoot, "linked"),
                    process.platform === "win32" ? "junction" : "dir",
                );
                fs.writeFileSync(path.join(outside, "deployment.yaml"), yaml);
                const folder = nested ? "linked/not-created/k8s" : "linked";
                await assert.rejects(resolveK8sManifestFolder(moduleRoot, folder), /Invalid k8sManifestFolder/);
                await assert.rejects(
                    writeK8sManifest(moduleRoot, folder, "deployment.yaml", "overwritten"),
                    /Invalid k8sManifestFolder/,
                );
                assert.deepStrictEqual((await scanManifestsForModulePaths([moduleRoot], folder)).get(moduleRoot), []);
                assert.deepStrictEqual(fs.readdirSync(outside), ["deployment.yaml"]);
                assert.strictEqual(fs.readFileSync(path.join(outside, "deployment.yaml"), "utf8"), yaml);
            });
        }
    }

    it("rejects modules outside the repository or reached through a junction", async () => {
        fs.symlinkSync(
            outside,
            path.join(moduleRoot, "linked-module"),
            process.platform === "win32" ? "junction" : "dir",
        );
        for (const module of [outside, path.join(moduleRoot, "linked-module")]) {
            await assert.rejects(resolveK8sManifestFolder(module, "k8s", moduleRoot), /Invalid k8sManifestFolder/);
            assert.deepStrictEqual((await scanManifestsForModulePaths([module], "k8s", moduleRoot)).get(module), []);
        }
    });

    it("rejects file symlinks and does not scan linked files or descendant directories", async function () {
        // File symlinks require special privileges on Windows; junction cases above run everywhere.
        if (process.platform === "win32") this.skip();
        fs.mkdirSync(path.join(moduleRoot, "k8s"));
        const sentinel = path.join(outside, "deployment.yaml");
        fs.writeFileSync(sentinel, yaml);
        fs.symlinkSync(sentinel, path.join(moduleRoot, "k8s", "deployment.yaml"));
        fs.symlinkSync(outside, path.join(moduleRoot, "k8s", "nested"));
        fs.symlinkSync(path.join(outside, "missing.yaml"), path.join(moduleRoot, "k8s", "dangling.yaml"));
        for (const filename of ["deployment.yaml", "dangling.yaml"]) {
            await assert.rejects(
                writeK8sManifest(moduleRoot, "k8s", filename, "overwritten"),
                /Invalid k8sManifestFolder/,
            );
        }
        assert.strictEqual(fs.readFileSync(sentinel, "utf8"), yaml);
        assert.deepStrictEqual((await scanManifestsForModulePaths([moduleRoot], "k8s")).get(moduleRoot), []);
        assert.ok(!fs.existsSync(path.join(outside, "missing.yaml")));
    });

    it("rejects hard links without overwriting their external target", async () => {
        fs.mkdirSync(path.join(moduleRoot, "k8s"));
        const sentinel = path.join(outside, "deployment.yaml");
        fs.writeFileSync(sentinel, yaml);
        fs.linkSync(sentinel, path.join(moduleRoot, "k8s", "deployment.yaml"));
        await assert.rejects(writeK8sManifest(moduleRoot, "k8s", "deployment.yaml", "replacement"), /single link/);
        assert.strictEqual(fs.readFileSync(sentinel, "utf8"), yaml);
        assert.strictEqual(fs.readFileSync(path.join(moduleRoot, "k8s", "deployment.yaml"), "utf8"), yaml);
    });

    it("preserves private manifest permissions and creates new manifests privately", async function () {
        if (process.platform === "win32") this.skip();
        const destination = await writeK8sManifest(moduleRoot, "k8s", "secret.yaml", yaml);
        assert.strictEqual(fs.statSync(destination).mode & 0o777, 0o600);
        fs.chmodSync(destination, 0o600);
        const inode = fs.statSync(destination).ino;
        await writeK8sManifest(moduleRoot, "k8s", "secret.yaml", "updated");
        assert.strictEqual(fs.statSync(destination).ino, inode);
        assert.strictEqual(fs.statSync(destination).mode & 0o777, 0o600);
        assert.strictEqual(fs.readFileSync(destination, "utf8"), "updated");
    });

    it("closes and removes a partially written new file on failure", async () => {
        const open = fsp.open;
        const failure = new Error("simulated write failure");
        let close: sinon.SinonSpy | undefined;
        sinon.stub(fsp, "open").callsFake(async (...args: Parameters<typeof fsp.open>) => {
            const handle = await open(...args);
            close = sinon.spy(handle, "close");
            const write = handle.writeFile.bind(handle);
            sinon.stub(handle, "writeFile").callsFake(async () => {
                await write("partial secret");
                throw failure;
            });
            return handle;
        });
        await assert.rejects(writeK8sManifest(moduleRoot, "k8s", "secret.yaml", yaml), (error) => error === failure);
        assert.ok(close?.calledOnce);
        assert.deepStrictEqual(fs.readdirSync(path.join(moduleRoot, "k8s")), []);
    });

    it("does not unlink a file it failed to open exclusively", async () => {
        const unlink = sinon.spy(fsp, "unlink");
        const failure = Object.assign(new Error("already exists"), { code: "EEXIST" });
        sinon.stub(fsp, "open").rejects(failure);
        await assert.rejects(writeK8sManifest(moduleRoot, "k8s", "secret.yaml", yaml), (error) => error === failure);
        sinon.assert.notCalled(unlink);
    });

    it("preserves a write error when incomplete-file cleanup also fails", async () => {
        const failure = new Error("simulated write failure");
        const open = fsp.open;
        sinon.stub(fsp, "open").callsFake(async (...args: Parameters<typeof fsp.open>) => {
            const handle = await open(...args);
            sinon.stub(handle, "writeFile").rejects(failure);
            return handle;
        });
        sinon.stub(fsp, "unlink").rejects(Object.assign(new Error("cleanup failed"), { code: "EACCES" }));
        await assert.rejects(writeK8sManifest(moduleRoot, "k8s", "secret.yaml", yaml), (error) => error === failure);
        assert.strictEqual(fs.readFileSync(path.join(moduleRoot, "k8s", "secret.yaml"), "utf8"), "");
    });

    it("rejects an existing non-directory manifest folder", async () => {
        fs.writeFileSync(path.join(moduleRoot, "k8s"), "sentinel");
        await assert.rejects(resolveK8sManifestFolder(moduleRoot, "k8s"), /expected a directory/);
        assert.strictEqual(fs.readFileSync(path.join(moduleRoot, "k8s"), "utf8"), "sentinel");
    });

    it("preserves read-only manifests rather than replacing them", async function () {
        if (process.platform === "win32") this.skip();
        fs.mkdirSync(path.join(moduleRoot, "k8s"));
        const destination = path.join(moduleRoot, "k8s", "deployment.yaml");
        fs.writeFileSync(destination, "protected", { mode: 0o444 });
        try {
            await assert.rejects(writeK8sManifest(moduleRoot, "k8s", "deployment.yaml", yaml), /read-only/);
            assert.strictEqual(fs.readFileSync(destination, "utf8"), "protected");
            assert.strictEqual(fs.statSync(destination).mode & 0o777, 0o444);
        } finally {
            fs.chmodSync(destination, 0o600);
        }
    });

    it("preserves the existing ACL and inode when updating a manifest", async function () {
        if (process.platform !== "darwin" && process.platform !== "linux") this.skip();
        if (process.platform === "linux") {
            try {
                execFileSync("getfacl", ["--version"], { stdio: "ignore" });
            } catch {
                this.skip();
            }
        }
        fs.mkdirSync(path.join(moduleRoot, "k8s"));
        const destination = path.join(moduleRoot, "k8s", "secret.yaml");
        fs.writeFileSync(destination, "original", { mode: 0o640 });
        if (process.platform === "darwin") {
            execFileSync("chmod", ["+a", "everyone deny read", destination]);
        } else {
            execFileSync("setfacl", ["-m", "u:65534:---", destination]);
            execFileSync("setfacl", ["-m", "d:u:65534:r--", path.dirname(destination)]);
        }
        const acl = () =>
            process.platform === "darwin"
                ? execFileSync("ls", ["-le", destination], { encoding: "utf8" }).split("\n").slice(1).join("\n")
                : execFileSync("getfacl", ["-cp", destination], { encoding: "utf8" });
        try {
            const before = acl();
            const inode = fs.statSync(destination).ino;
            await writeK8sManifest(moduleRoot, "k8s", "secret.yaml", "new");
            assert.strictEqual(fs.statSync(destination).ino, inode);
            assert.strictEqual(acl(), before);
        } finally {
            if (process.platform === "darwin") execFileSync("chmod", ["-N", destination]);
        }
        assert.strictEqual(fs.readFileSync(destination, "utf8"), "new");
    });

    it("ignores a linked .gitignore without opening its external target", async function () {
        if (process.platform === "win32") this.skip();
        fs.writeFileSync(path.join(outside, "ignore"), "hidden\n");
        fs.symlinkSync(path.join(outside, "ignore"), path.join(moduleRoot, ".gitignore"));
        const open = sinon.spy(fsp, "open");
        assert.deepStrictEqual([...(await loadGitignoreDirs(moduleRoot))], []);
        sinon.assert.notCalled(open);
    });

    it("ignores a FIFO .gitignore without opening it", async function () {
        if (process.platform === "win32") this.skip();
        execFileSync("mkfifo", [path.join(moduleRoot, ".gitignore")]);
        const open = sinon.spy(fsp, "open");
        assert.deepStrictEqual([...(await loadGitignoreDirs(moduleRoot))], []);
        sinon.assert.notCalled(open);
    });

    it("bounds .gitignore reads and ignores non-regular metadata", async () => {
        fs.writeFileSync(path.join(moduleRoot, ".gitignore"), "x".repeat(64 * 1024 + 1));
        assert.deepStrictEqual([...(await loadGitignoreDirs(moduleRoot))], []);
        fs.unlinkSync(path.join(moduleRoot, ".gitignore"));
        fs.mkdirSync(path.join(moduleRoot, ".gitignore"));
        assert.deepStrictEqual([...(await loadGitignoreDirs(moduleRoot))], []);
    });

    it("retains complete leading gitignore rules and warns about skipped rules", async () => {
        const warn = sinon.stub(logger, "warn");
        fs.writeFileSync(path.join(moduleRoot, ".gitignore"), `hidden/\n${"x".repeat(64 * 1024)}\nlater/\n`);
        assert.deepStrictEqual([...(await loadGitignoreDirs(moduleRoot))], ["hidden"]);
        sinon.assert.calledWithMatch(warn, sinon.match(/remaining rules were skipped/));
        fs.mkdirSync(path.join(moduleRoot, "hidden"));
        fs.writeFileSync(path.join(moduleRoot, "hidden", "deployment.yaml"), yaml);
        assert.deepStrictEqual(await scanForK8sManifests(moduleRoot), []);
    });

    it("rejects dot, empty, NUL and alternate-stream output names", async () => {
        for (const filename of [
            "",
            ".",
            "..",
            "dir/..",
            "dir\\..",
            "x\0.yaml",
            "x:stream",
            ".. ",
            "NUL.yaml",
            "deploy.yaml.",
        ]) {
            await assert.rejects(
                writeK8sManifest(moduleRoot, "k8s", filename, yaml),
                /Invalid Kubernetes manifest filename/,
            );
        }
        assert.deepStrictEqual(fs.readdirSync(moduleRoot), []);
    });
});

describe("fileOperations", () => {
    let tempDir: string;

    before(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fileops-test-"));
    });

    after(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    describe("scanForDockerfiles", () => {
        let dockerDir: string;

        before(() => {
            dockerDir = path.join(tempDir, "docker-scan");
            fs.mkdirSync(dockerDir);
        });

        it("finds a Dockerfile at root level", async () => {
            const dir = path.join(dockerDir, "root-level");
            fs.mkdirSync(dir);
            fs.writeFileSync(path.join(dir, "Dockerfile"), "FROM node:20");

            const result = await scanForDockerfiles(dir);

            assert.strictEqual(result.length, 1);
            assert.ok(result[0].endsWith("Dockerfile"));
        });

        it("finds Dockerfiles in subdirectories", async () => {
            const dir = path.join(dockerDir, "nested");
            fs.mkdirSync(dir);
            fs.mkdirSync(path.join(dir, "frontend"), { recursive: true });
            fs.mkdirSync(path.join(dir, "api"), { recursive: true });
            fs.writeFileSync(path.join(dir, "frontend", "Dockerfile"), "FROM node:20");
            fs.writeFileSync(path.join(dir, "api", "Dockerfile"), "FROM python:3.12");

            const result = await scanForDockerfiles(dir);

            assert.strictEqual(result.length, 2);
            assert.ok(result.some((p) => p.includes("frontend")));
            assert.ok(result.some((p) => p.includes("api")));
        });

        it("returns shallowest Dockerfile first", async () => {
            const dir = path.join(dockerDir, "depth-order");
            fs.mkdirSync(dir);
            fs.mkdirSync(path.join(dir, "services", "web"), { recursive: true });
            fs.writeFileSync(path.join(dir, "services", "web", "Dockerfile"), "FROM node:20");
            fs.writeFileSync(path.join(dir, "Dockerfile"), "FROM alpine");

            const result = await scanForDockerfiles(dir);

            assert.strictEqual(result.length, 2);
            // Root Dockerfile should come first (shallowest)
            assert.ok(result[0].endsWith(path.join("depth-order", "Dockerfile")));
        });

        it("ignores files in excluded directories", async () => {
            const dir = path.join(dockerDir, "excluded");
            fs.mkdirSync(dir);
            fs.mkdirSync(path.join(dir, "node_modules", "some-pkg"), { recursive: true });
            fs.mkdirSync(path.join(dir, "src"), { recursive: true });
            fs.writeFileSync(path.join(dir, "node_modules", "some-pkg", "Dockerfile"), "FROM node:20");
            fs.writeFileSync(path.join(dir, "src", "Dockerfile"), "FROM node:20");

            const result = await scanForDockerfiles(dir);

            assert.strictEqual(result.length, 1);
            assert.ok(result[0].includes("src"));
        });

        it("does not match files containing 'Dockerfile' in the name", async () => {
            const dir = path.join(dockerDir, "exact-match");
            fs.mkdirSync(dir);
            fs.writeFileSync(path.join(dir, "Dockerfile"), "FROM node:20");
            fs.writeFileSync(path.join(dir, "Dockerfile.bak"), "FROM node:18");
            fs.writeFileSync(path.join(dir, "README-Dockerfile.md"), "docs");

            const result = await scanForDockerfiles(dir);

            assert.strictEqual(result.length, 1);
            assert.ok(result[0].endsWith("Dockerfile"));
        });

        it("returns empty array when no Dockerfiles exist", async () => {
            const dir = path.join(dockerDir, "empty");
            fs.mkdirSync(dir);
            fs.writeFileSync(path.join(dir, "index.ts"), "console.log('hello')");

            const result = await scanForDockerfiles(dir);

            assert.strictEqual(result.length, 0);
        });

        it("returns empty array for non-existent directory", async () => {
            const result = await scanForDockerfiles(path.join(dockerDir, "does-not-exist"));
            assert.strictEqual(result.length, 0);
        });

        it("does not scan beyond depth 3", async () => {
            const dir = path.join(dockerDir, "deep");
            // depth 0: dir, 1: a, 2: b, 3: c, 4: d — Dockerfile at depth 4 should not be found
            const deepPath = path.join(dir, "a", "b", "c", "d");
            fs.mkdirSync(deepPath, { recursive: true });
            fs.writeFileSync(path.join(deepPath, "Dockerfile"), "FROM alpine");
            // Dockerfile at depth 3 should be found
            fs.writeFileSync(path.join(dir, "a", "b", "c", "Dockerfile"), "FROM alpine");

            const result = await scanForDockerfiles(dir);

            assert.strictEqual(result.length, 1);
            assert.ok(result[0].includes(path.join("a", "b", "c", "Dockerfile")));
            assert.ok(!result[0].includes(path.join("c", "d", "Dockerfile")));
        });

        it("skips Java/IDE excluded directories", async () => {
            const dir = path.join(dockerDir, "java-excluded");
            fs.mkdirSync(dir);
            for (const excluded of [".gradle", ".idea", ".settings", ".mvn"]) {
                fs.mkdirSync(path.join(dir, excluded), { recursive: true });
                fs.writeFileSync(path.join(dir, excluded, "Dockerfile"), "FROM gradle");
            }
            fs.mkdirSync(path.join(dir, "app"), { recursive: true });
            fs.writeFileSync(path.join(dir, "app", "Dockerfile"), "FROM openjdk:21");

            const result = await scanForDockerfiles(dir);

            assert.strictEqual(result.length, 1);
            assert.ok(result[0].includes("app"));
        });
    });

    describe("scanForK8sManifests", () => {
        let k8sDir: string;

        before(() => {
            k8sDir = path.join(tempDir, "k8s-scan");
            fs.mkdirSync(k8sDir);
        });

        it("finds valid K8s manifests (.yaml)", async () => {
            const dir = path.join(k8sDir, "yaml-ext");
            fs.mkdirSync(path.join(dir, "k8s"), { recursive: true });
            fs.writeFileSync(
                path.join(dir, "k8s", "deployment.yaml"),
                "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n",
            );

            const result = await scanForK8sManifests(dir);

            assert.strictEqual(result.length, 1);
            assert.ok(result[0].endsWith("deployment.yaml"));
        });

        it("finds valid K8s manifests (.yml)", async () => {
            const dir = path.join(k8sDir, "yml-ext");
            fs.mkdirSync(path.join(dir, "manifests"), { recursive: true });
            fs.writeFileSync(
                path.join(dir, "manifests", "service.yml"),
                "apiVersion: v1\nkind: Service\nmetadata:\n  name: web\n",
            );

            const result = await scanForK8sManifests(dir);

            assert.strictEqual(result.length, 1);
            assert.ok(result[0].endsWith("service.yml"));
        });

        it("ignores YAML files that are not K8s manifests", async () => {
            const dir = path.join(k8sDir, "non-k8s");
            fs.mkdirSync(dir);
            fs.writeFileSync(path.join(dir, "config.yaml"), "database:\n  host: localhost\n  port: 5432\n");

            const result = await scanForK8sManifests(dir);

            assert.strictEqual(result.length, 0);
        });

        it("ignores YAML with apiVersion but no valid kind", async () => {
            const dir = path.join(k8sDir, "no-kind");
            fs.mkdirSync(dir);
            fs.writeFileSync(path.join(dir, "bad.yaml"), "apiVersion: v1\ndata:\n  key: value\n");

            const result = await scanForK8sManifests(dir);

            assert.strictEqual(result.length, 0);
        });

        it("ignores YAML with kind but no apiVersion", async () => {
            const dir = path.join(k8sDir, "no-api");
            fs.mkdirSync(dir);
            fs.writeFileSync(path.join(dir, "bad.yaml"), "kind: Deployment\nmetadata:\n  name: web\n");

            const result = await scanForK8sManifests(dir);

            assert.strictEqual(result.length, 0);
        });

        it("handles CRLF line endings", async () => {
            const dir = path.join(k8sDir, "crlf");
            fs.mkdirSync(dir);
            fs.writeFileSync(
                path.join(dir, "deploy.yaml"),
                "apiVersion: apps/v1\r\nkind: Deployment\r\nmetadata:\r\n  name: web\r\n",
            );

            const result = await scanForK8sManifests(dir);

            assert.strictEqual(result.length, 1);
        });

        it("returns empty array when no manifests exist", async () => {
            const dir = path.join(k8sDir, "empty");
            fs.mkdirSync(dir);
            fs.writeFileSync(path.join(dir, "README.md"), "# Hello");

            const result = await scanForK8sManifests(dir);

            assert.strictEqual(result.length, 0);
        });

        it("returns empty array for non-existent directory", async () => {
            const result = await scanForK8sManifests(path.join(k8sDir, "does-not-exist"));
            assert.strictEqual(result.length, 0);
        });

        it("ignores non-YAML files", async () => {
            const dir = path.join(k8sDir, "mixed-files");
            fs.mkdirSync(dir);
            fs.writeFileSync(path.join(dir, "readme.md"), "# docs");
            fs.writeFileSync(path.join(dir, "config.json"), '{"key":"value"}');
            fs.writeFileSync(
                path.join(dir, "deploy.yaml"),
                "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n",
            );

            const result = await scanForK8sManifests(dir);

            assert.strictEqual(result.length, 1);
            assert.ok(result[0].endsWith("deploy.yaml"));
        });

        it("rejects kind values that are not PascalCase", async () => {
            const dir = path.join(k8sDir, "bad-kind");
            fs.mkdirSync(dir);
            fs.writeFileSync(path.join(dir, "lower.yaml"), "apiVersion: v1\nkind: deployment\n");
            fs.writeFileSync(path.join(dir, "dashed.yaml"), "apiVersion: v1\nkind: My-Resource\n");

            const result = await scanForK8sManifests(dir);

            assert.strictEqual(result.length, 0);
        });

        it("finds manifests in directories with spaces in path", async () => {
            const dir = path.join(k8sDir, "my service");
            fs.mkdirSync(path.join(dir, "k8s"), { recursive: true });
            fs.writeFileSync(
                path.join(dir, "k8s", "deploy.yaml"),
                "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: svc\n",
            );

            const result = await scanForK8sManifests(dir);

            assert.strictEqual(result.length, 1);
        });
    });

    describe("scanManifestsForModulePaths", () => {
        let modulesDir: string;

        before(() => {
            modulesDir = path.join(tempDir, "modules-scan");
            fs.mkdirSync(modulesDir);
        });

        const writeManifest = (file: string, kind: string = "Deployment") => {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, `apiVersion: apps/v1\nkind: ${kind}\nmetadata:\n  name: x\n`);
        };

        it("returns a map keyed by module path with absolute manifest paths", async () => {
            const root = path.join(modulesDir, "happy");
            const frontend = path.join(root, "frontend");
            const api = path.join(root, "api");
            writeManifest(path.join(frontend, "k8s", "deployment.yaml"));
            writeManifest(path.join(api, "k8s", "deployment.yaml"), "Deployment");
            writeManifest(path.join(api, "k8s", "service.yaml"), "Service");

            const result = await scanManifestsForModulePaths([frontend, api]);

            assert.strictEqual(result.size, 2);
            assert.ok(result.has(frontend));
            assert.ok(result.has(api));
            assert.strictEqual(result.get(frontend)!.length, 1);
            assert.ok(result.get(frontend)![0].endsWith(path.join("frontend", "k8s", "deployment.yaml")));
            assert.strictEqual(result.get(api)!.length, 2);
            assert.ok(result.get(api)!.every((p) => path.isAbsolute(p)));
        });

        it("represents modules with no k8s folder as an empty array (not omitted)", async () => {
            const root = path.join(modulesDir, "missing");
            const withK8s = path.join(root, "with");
            const without = path.join(root, "without");
            fs.mkdirSync(without, { recursive: true });
            writeManifest(path.join(withK8s, "k8s", "deployment.yaml"));

            const result = await scanManifestsForModulePaths([withK8s, without]);

            assert.strictEqual(result.size, 2);
            assert.strictEqual(result.get(withK8s)!.length, 1);
            assert.deepStrictEqual(result.get(without), []);
        });

        it("represents modules with empty k8s folder as an empty array", async () => {
            const root = path.join(modulesDir, "empty-k8s");
            fs.mkdirSync(path.join(root, "k8s"), { recursive: true });

            const result = await scanManifestsForModulePaths([root]);

            assert.deepStrictEqual(result.get(root), []);
        });

        it("supports a custom k8s folder name", async () => {
            const root = path.join(modulesDir, "custom-folder");
            writeManifest(path.join(root, "manifests", "deployment.yaml"));
            // A "k8s" folder elsewhere with a manifest should NOT be picked up.
            writeManifest(path.join(root, "k8s", "deployment.yaml"));

            const result = await scanManifestsForModulePaths([root], "manifests");

            assert.strictEqual(result.get(root)!.length, 1);
            assert.ok(result.get(root)![0].includes(path.join("manifests", "deployment.yaml")));
        });

        it("deduplicates repeated module paths in the input", async () => {
            const root = path.join(modulesDir, "dup");
            writeManifest(path.join(root, "k8s", "deployment.yaml"));

            const result = await scanManifestsForModulePaths([root, root, root]);

            // Even though the input had 3 entries, the map should have a single key.
            assert.strictEqual(result.size, 1);
            assert.strictEqual(result.get(root)!.length, 1);
        });

        it("returns an empty map when given no module paths", async () => {
            const result = await scanManifestsForModulePaths([]);
            assert.strictEqual(result.size, 0);
        });

        it("paths in the map are workspace-convertible via path.relative by callers", async () => {
            const workspaceRoot = path.join(modulesDir, "ws");
            const moduleAbs = path.join(workspaceRoot, "services", "api");
            writeManifest(path.join(moduleAbs, "k8s", "deployment.yaml"));

            const result = await scanManifestsForModulePaths([moduleAbs]);
            const hits = result.get(moduleAbs)!;
            assert.strictEqual(hits.length, 1);
            const rel = path.relative(workspaceRoot, hits[0]);
            assert.ok(!rel.startsWith(".."), `Manifest path should be inside workspace; got ${rel}`);
            assert.ok(rel.endsWith(path.join("services", "api", "k8s", "deployment.yaml")));
        });
    });

    describe("loadGitignoreDirs", () => {
        it("returns an empty set when no .gitignore exists", async () => {
            const dir = path.join(tempDir, "gi-none");
            fs.mkdirSync(dir);

            const result = await loadGitignoreDirs(dir);

            assert.strictEqual(result.size, 0);
        });

        it("extracts plain directory names, including anchored and trailing-slash forms", async () => {
            const dir = path.join(tempDir, "gi-plain");
            fs.mkdirSync(dir);
            fs.writeFileSync(path.join(dir, ".gitignore"), ["mybuild/", "/generated", "cache"].join("\n"));

            const result = await loadGitignoreDirs(dir);

            assert.ok(result.has("mybuild"));
            assert.ok(result.has("generated"));
            assert.ok(result.has("cache"));
        });

        it("ignores blanks, comments, negations, globs, and nested paths", async () => {
            const dir = path.join(tempDir, "gi-skip");
            fs.mkdirSync(dir);
            fs.writeFileSync(
                path.join(dir, ".gitignore"),
                ["", "# a comment", "!keep", "*.log", "build/**", "nested/path/", "logs"].join("\n"),
            );

            const result = await loadGitignoreDirs(dir);

            assert.ok(result.has("logs"));
            assert.ok(!result.has("keep"));
            assert.ok(!result.has("*.log"));
            assert.ok(!result.has("build"));
            assert.ok(!result.has("nested"));
            assert.ok(!result.has("path"));
        });
    });

    describe("getEffectiveExcludedDirs", () => {
        it("merges the static exclusion set with .gitignore entries", async () => {
            const dir = path.join(tempDir, "eff-merge");
            fs.mkdirSync(dir);
            fs.writeFileSync(path.join(dir, ".gitignore"), "mybuild/\n");

            const result = await getEffectiveExcludedDirs(dir);

            assert.ok(result.has("node_modules"), "static entry should be present");
            assert.ok(result.has("mybuild"), "gitignore entry should be present");
        });

        it("falls back to the static set when no .gitignore exists", async () => {
            const dir = path.join(tempDir, "eff-none");
            fs.mkdirSync(dir);

            const result = await getEffectiveExcludedDirs(dir);

            assert.ok(result.has("node_modules"));
        });
    });

    describe("scanForDockerfiles + .gitignore", () => {
        it("skips a Dockerfile inside a directory listed in .gitignore", async () => {
            const dir = path.join(tempDir, "gi-docker");
            fs.mkdirSync(dir);
            fs.writeFileSync(path.join(dir, ".gitignore"), "mybuild/\n");
            fs.mkdirSync(path.join(dir, "mybuild"), { recursive: true });
            fs.mkdirSync(path.join(dir, "src"), { recursive: true });
            fs.writeFileSync(path.join(dir, "mybuild", "Dockerfile"), "FROM node:20");
            fs.writeFileSync(path.join(dir, "src", "Dockerfile"), "FROM node:20");

            const result = await scanForDockerfiles(dir);

            assert.strictEqual(result.length, 1);
            assert.ok(result[0].includes("src"));
        });

        it("finds the Dockerfile when the directory is not gitignored", async () => {
            const dir = path.join(tempDir, "gi-docker-nomatch");
            fs.mkdirSync(dir);
            fs.writeFileSync(path.join(dir, ".gitignore"), "somethingelse/\n");
            fs.mkdirSync(path.join(dir, "mybuild"), { recursive: true });
            fs.writeFileSync(path.join(dir, "mybuild", "Dockerfile"), "FROM node:20");

            const result = await scanForDockerfiles(dir);

            assert.strictEqual(result.length, 1);
            assert.ok(result[0].includes("mybuild"));
        });
    });

    describe("isExcludedModulePath", () => {
        const root = path.join(path.sep, "repo");

        it("returns false for the root itself", () => {
            assert.strictEqual(isExcludedModulePath(root, root), false);
        });

        it("returns false for paths outside the root", () => {
            assert.strictEqual(isExcludedModulePath(path.join(path.sep, "other", "app"), root), false);
        });

        it("matches a static excluded segment by default", () => {
            assert.strictEqual(isExcludedModulePath(path.join(root, ".next", "standalone"), root), true);
        });

        it("does not match a non-excluded module by default", () => {
            assert.strictEqual(isExcludedModulePath(path.join(root, "services", "api"), root), false);
        });

        it("honors an extra excluded set passed in (e.g. from .gitignore)", () => {
            const excluded = new Set(["mybuild"]);
            assert.strictEqual(isExcludedModulePath(path.join(root, "mybuild", "app"), root, excluded), true);
            assert.strictEqual(isExcludedModulePath(path.join(root, "services"), root, excluded), false);
        });
    });
});
