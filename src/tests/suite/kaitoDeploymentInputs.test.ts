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
