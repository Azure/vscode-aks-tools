import * as assert from "assert";
import * as path from "path";
import fs from "fs/promises";
import * as sinon from "sinon";
import * as vscode from "vscode";
import * as k8s from "vscode-kubernetes-tools-api";
import { withPrivateTempFile } from "../../commands/utils/tempfile";
import * as kubectl from "../../commands/utils/kubectl";
import * as helpers from "../../panels/utilities/KaitoHelpers";
import { aksKaitoDeployCRD } from "../../commands/aksKaito/aksKaitoDeployCRD";
import * as auth from "../../auth/azureAuth";
import * as subscriptions from "../../commands/utils/subscriptions";
import * as clusterfilter from "../../commands/utils/clusterfilter";
import * as clusters from "../../commands/utils/clusters";
import { ReadyAzureSessionProvider } from "../../auth/types";
import * as privateDirectory from "../../commands/utils/privateTempDirectory";
import * as shell from "../../commands/utils/shell";
import * as executable from "../../commands/utils/kubectlExecutable";
import { kubectlProcessRunner } from "../../commands/utils/kubectlProcess";
import { tmpdir } from "os";

describe("KAITO private deployment inputs", () => {
    afterEach(() => sinon.restore());

    it("creates isolated private inputs and removes them after use", async () => {
        let first = "";
        let second = "";
        await withPrivateTempFile("sentinel-kubeconfig", async (filename) => {
            first = filename;
            assert.strictEqual(await fs.readFile(filename, "utf8"), "sentinel-kubeconfig");
            assert.strictEqual(path.basename(filename), "input");
            assert.ok(!(await fs.lstat(filename)).isSymbolicLink());
            if (process.platform !== "win32") {
                assert.strictEqual((await fs.stat(filename)).mode & 0o777, 0o600);
                assert.strictEqual((await fs.stat(path.dirname(filename))).mode & 0o777, 0o700);
            }
            await withPrivateTempFile("second", async (other) => {
                second = other;
                assert.notStrictEqual(path.dirname(other), path.dirname(first));
            });
        });
        for (const filename of [first, second]) {
            await assert.rejects(fs.stat(path.dirname(filename)), { code: "ENOENT" });
        }
    });

    it("removes kubeconfig input when the callback rejects", async () => {
        let filename = "";
        const failure = new Error("deployment rejected");
        await assert.rejects(
            withPrivateTempFile("sentinel", async (file) => {
                filename = file;
                throw failure;
            }),
            (error) => error === failure,
        );
        await assert.rejects(fs.stat(path.dirname(filename)), { code: "ENOENT" });
    });

    it("closes partial writes and removes the directory before rejecting", async () => {
        const open = fs.open;
        let filename = "";
        let close: sinon.SinonSpy | undefined;
        const failure = new Error("write failed");
        sinon.stub(fs, "open").callsFake(async (...args: Parameters<typeof fs.open>) => {
            filename = String(args[0]);
            const handle = await open(...args);
            close = sinon.spy(handle, "close");
            const write = handle.writeFile.bind(handle);
            sinon.stub(handle, "writeFile").callsFake(async () => {
                await write("partial sentinel");
                throw failure;
            });
            return handle;
        });
        const callback = sinon.stub();
        await assert.rejects(withPrivateTempFile("sentinel", callback), (error) => error === failure);
        assert.ok(close?.calledOnce);
        sinon.assert.notCalled(callback);
        await assert.rejects(fs.stat(path.dirname(filename)), { code: "ENOENT" });
    });

    it("uses exclusive creation and cleans up on open failure", async () => {
        const open = sinon.stub(fs, "open").rejects(Object.assign(new Error("exists"), { code: "EEXIST" }));
        const callback = sinon.stub();
        await assert.rejects(withPrivateTempFile("sentinel", callback), { code: "EEXIST" });
        assert.strictEqual(open.firstCall.args[1], "wx");
        assert.strictEqual(open.firstCall.args[2], 0o600);
        sinon.assert.notCalled(callback);
        await assert.rejects(fs.stat(path.dirname(String(open.firstCall.args[0]))), { code: "ENOENT" });
    });

    it("passes deployment YAML only on sensitive stdin", async () => {
        const api = { api: {} } as k8s.APIAvailable<k8s.KubectlV1>;
        const success = { succeeded: true as const, result: { code: 0, stdout: "applied", stderr: "" } };
        const invoke = sinon.stub(kubectl, "invokeKubectlCommandArgs").resolves(success);
        const yaml = "apiVersion: v1\nkind: Secret\nstringData:\n  token: sentinel\n";
        assert.deepStrictEqual(await helpers.deployModel(yaml, api, "/test/config"), success);
        sinon.assert.calledOnceWithExactly(invoke, api, "/test/config", ["apply", "-f", "-"], undefined, {
            stdin: yaml,
            sensitiveStdin: true,
        });
        invoke.resolves({ succeeded: false, error: "deployment failed" });
        assert.deepStrictEqual(await helpers.deployModel(yaml, api, "/test/config"), {
            succeeded: false,
            error: "deployment failed",
        });
    });

    for (const sensitiveStdin of [true, false]) {
        it(`uses the real kubectl wrapper for diagnostic redaction=${sensitiveStdin}`, async () => {
            sinon.stub(executable, "getKubectlSettings").returns({} as never);
            sinon.stub(executable, "resolveKubectlInvocation").resolves({} as never);
            const execute = sinon.stub(kubectlProcessRunner, "execute").resolves({
                code: 1,
                stdout: "",
                stderr: "Workspace validation failed: sentinel-detail",
            });
            const api = { api: {} } as k8s.APIAvailable<k8s.KubectlV1>;
            const result = await helpers.deployModel("manifest", api, "/test/config", { sensitiveStdin });
            assert.ok(!result.succeeded);
            assert.strictEqual(result.error.includes("sentinel-detail"), !sensitiveStdin);
            execute.rejects(new Error("sentinel-execution-error"));
            const rejected = await helpers.deployModel("manifest", api, "/test/config", { sensitiveStdin });
            assert.ok(!rejected.succeeded);
            assert.strictEqual(rejected.error.includes("sentinel-execution-error"), !sensitiveStdin);
        });
    }

    it("establishes Windows ACLs before opening a credential file and fails closed", async () => {
        const platform = process.platform;
        const mkdtemp = fs.mkdtemp;
        let directory = "";
        sinon.stub(fs, "mkdtemp").callsFake(async (...args: Parameters<typeof fs.mkdtemp>) => {
            directory = String(await mkdtemp(...args));
            return directory;
        });
        // Restore the native platform inside the ACL stub so native cleanup works.
        const platformStub = sinon.stub(process, "platform").value("win32");
        const open = sinon.spy(fs, "open");
        sinon.stub(privateDirectory, "protectWindowsTempDirectory").callsFake(async () => {
            platformStub.value(platform);
            sinon.assert.notCalled(open);
            throw new Error("ACL rejected");
        });
        const callback = sinon.stub();
        await assert.rejects(withPrivateTempFile("sentinel", callback), /ACL rejected/);
        sinon.assert.notCalled(callback);
        sinon.assert.notCalled(open);
        await assert.rejects(fs.stat(directory), { code: "ENOENT" });
    });

    it("uses a fixed Windows script and keeps paths out of script source", async () => {
        sinon.stub(process, "env").value({ ...process.env, SystemRoot: "C:\\Windows" });
        const exec = sinon
            .stub(shell, "execFile")
            .resolves({ succeeded: true, result: { code: 0, stdout: "", stderr: "" } });
        const hostilePath = "C:\\Temp\\a'; unexpected-command; '";
        await privateDirectory.protectWindowsTempDirectory(hostilePath);
        assert.strictEqual(exec.firstCall.args[0], "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
        assert.ok(!exec.firstCall.args[1].join(" ").includes(hostilePath));
        assert.strictEqual(exec.firstCall.args[2]?.envAdditions?.AKS_PRIVATE_TEMP_DIRECTORY, hostilePath);
        exec.resolves({ succeeded: false, error: "ACL failure" });
        await assert.rejects(privateDirectory.protectWindowsTempDirectory(hostilePath), /credentials were not written/);
    });

    it("removes inherited Windows read access before creating credentials", async function () {
        if (process.platform !== "win32") this.skip();
        this.timeout(30_000);
        const parent = await fs.mkdtemp(path.join(tmpdir(), "aks-acl-test-"));
        const systemRoot = process.env.SystemRoot!;
        try {
            const granted = await shell.execFile(path.join(systemRoot, "System32", "icacls.exe"), [
                parent,
                "/grant",
                "*S-1-1-0:(OI)(CI)RX",
            ]);
            assert.ok(granted.succeeded);
            sinon.stub(fs, "mkdtemp").callsFake(async () => {
                const directory = path.join(parent, "private");
                await fs.mkdir(directory);
                return directory;
            });
            await withPrivateTempFile("sentinel", async (filename) => {
                const script = `$ErrorActionPreference='Stop'; $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; foreach ($p in @($env:AKS_ACL_FILE,(Split-Path -Parent $env:AKS_ACL_FILE))) { $acl=Get-Acl -LiteralPath $p; $rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])); if ($rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid -or $rules[0].AccessControlType -ne 'Allow') { throw 'Unexpected ACL' } }`;
                const checked = await shell.execFile(
                    path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
                    [
                        "-NoProfile",
                        "-NonInteractive",
                        "-EncodedCommand",
                        Buffer.from(script, "utf16le").toString("base64"),
                    ],
                    { envAdditions: { AKS_ACL_FILE: filename } },
                );
                assert.ok(checked.succeeded, checked.succeeded ? "" : checked.error);
            });
            assert.deepStrictEqual(await fs.readdir(parent), []);
        } finally {
            await fs.rm(parent, { recursive: true, force: true });
        }
    });

    for (const outcome of ["success", "failure", "throw"] as const) {
        it(`cleans the command kubeconfig before post-deploy UI (${outcome})`, async () => {
            const api = { available: true, api: {} } as k8s.APIAvailable<k8s.KubectlV1>;
            sinon.stub(k8s.extension.kubectl, "v1").value(Promise.resolve(api));
            sinon.stub(vscode.window, "activeTextEditor").value({ document: { getText: () => "manifest sentinel" } });
            sinon
                .stub(auth, "getReadySessionProvider")
                .resolves({ succeeded: true, result: {} as ReadyAzureSessionProvider });
            sinon
                .stub(subscriptions, "getSubscriptions")
                .resolves({ succeeded: true, result: [{ displayName: "subscription", subscriptionId: "id" }] });
            sinon.stub(clusterfilter, "getClusterList").resolves({ succeeded: true, result: [] });
            // The command requires a nonempty list before its cluster picker.
            (clusterfilter.getClusterList as sinon.SinonStub).resolves({
                succeeded: true,
                result: [{ name: "cluster", resourceGroup: "group" }],
            });
            const pick = sinon.stub(vscode.window, "showQuickPick");
            pick.onFirstCall().resolves({ label: "subscription", description: "id" });
            pick.onSecondCall().resolves({
                label: "../../label-not-a-path",
                description: "group",
                payload: {},
            } as vscode.QuickPickItem);
            sinon.stub(clusters, "getKubeconfigYaml").resolves({ succeeded: true, result: "kubeconfig sentinel" });
            let filename = "";
            sinon.stub(helpers, "deployModel").callsFake(async (yaml, _api, config) => {
                filename = config;
                assert.strictEqual(yaml, "manifest sentinel");
                assert.strictEqual(await fs.readFile(config, "utf8"), "kubeconfig sentinel");
                assert.ok(!config.includes("label-not-a-path"));
                if (outcome === "throw") throw new Error("deployment rejected");
                return outcome === "success"
                    ? { succeeded: true, result: { code: 0, stdout: "", stderr: "" } }
                    : { succeeded: false, error: "failed" };
            });
            sinon.stub(vscode.window, "showInformationMessage").callsFake(async () => {
                await assert.rejects(fs.stat(path.dirname(filename)), { code: "ENOENT" });
                return undefined;
            });
            sinon.stub(vscode.window, "showErrorMessage");
            if (outcome === "throw") await assert.rejects(aksKaitoDeployCRD(), /deployment rejected/);
            else await aksKaitoDeployCRD();
            await assert.rejects(fs.stat(path.dirname(filename)), { code: "ENOENT" });
        });
    }
});
