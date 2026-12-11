import * as assert from "assert";
import * as sinon from "sinon";
import * as vscode from "vscode";
import * as k8s from "vscode-kubernetes-tools-api";
import { ReadyAzureSessionProvider } from "../../auth/types";
import { KaitoManagePanelDataProvider, parseServicePort } from "../../panels/KaitoManagePanel";
import { MessageSink } from "../../webview-contract/messaging";
import { ToWebViewMsgDef } from "../../webview-contract/webviewDefinitions/kaitoManage";
import * as kubectlModule from "../../commands/utils/kubectl";
import aksKaitoManage from "../../commands/aksKaito/aksKaitoManage";
import { IActionContext } from "@microsoft/vscode-azext-utils";
import * as azureAuth from "../../auth/azureAuth";
import * as host from "../../commands/utils/host";
import * as kaitoHelpers from "../../panels/utilities/KaitoHelpers";
import { BasePanel } from "../../panels/BasePanel";

describe("Kaito manage panel", () => {
    afterEach(() => {
        sinon.restore();
    });

    describe("parseServicePort", () => {
        it("accepts decimal ports in the valid range", () => {
            assert.strictEqual(parseServicePort("1"), 1);
            assert.strictEqual(parseServicePort("8080"), 8080);
            assert.strictEqual(parseServicePort("65535"), 65535);
            assert.strictEqual(parseServicePort(" 8080\n"), 8080);
        });

        it("rejects shell syntax and non-numeric output", () => {
            const payloads = [
                "8080&echo AKSC1RT_P3>P3.marker",
                "8080; touch /tmp/pwned",
                "8080 | whoami",
                "8080$(whoami)",
                "8080`whoami`",
                '8080" & whoami',
                "8080\nwhoami",
                "",
                " ",
                "0",
                "8o",
                "1e3",
                "-1",
                "1.5",
                "65536",
                "999999999999999999999999",
            ];

            for (const payload of payloads) {
                assert.strictEqual(parseServicePort(payload), undefined, `should reject: ${payload}`);
            }
        });
    });

    it("validates cluster-supplied names in the initial model list", async () => {
        const kubectl = { available: true, api: {} } as k8s.APIAvailable<k8s.KubectlV1>;
        const cloudExplorer = { available: true, api: {} } as k8s.APIAvailable<k8s.CloudExplorerV1>;
        const clusterExplorer = { available: true, api: {} } as k8s.APIAvailable<k8s.ClusterExplorerV1>;
        const sessionProvider = {} as ReadyAzureSessionProvider;
        const kubeConfigFile = { filePath: "/tmp/kubeconfig", dispose: sinon.stub() };

        sinon.stub(k8s.extension.kubectl, "v1").value(Promise.resolve(kubectl));
        sinon.stub(k8s.extension.cloudExplorer, "v1").value(Promise.resolve(cloudExplorer));
        sinon.stub(k8s.extension.clusterExplorer, "v1").value(Promise.resolve(clusterExplorer));
        sinon.stub(azureAuth, "getReadySessionProvider").resolves({ succeeded: true, result: sessionProvider });
        sinon.stub(host, "getExtension").returns({
            succeeded: true,
            result: { extensionUri: vscode.Uri.file("/extension") },
        } as ReturnType<typeof host.getExtension>);
        sinon.stub(kaitoHelpers, "getClusterDetails").resolves({
            clusterName: "cluster",
            subscriptionId: "subscription",
            resourceGroupName: "resource-group",
            kubeConfigFile,
            kconfigyaml: "kubeconfig",
        } as Awaited<ReturnType<typeof kaitoHelpers.getClusterDetails>>);
        sinon
            .stub(kaitoHelpers, "getKaitoInstallationStatus")
            .resolves({ kaitoInstalled: true, kaitoWorkspaceReady: true });

        const invoke = sinon.stub(kubectlModule, "invokeKubectlCommandArgs").resolves({
            succeeded: true,
            result: {
                code: 0,
                stdout: JSON.stringify({
                    items: [
                        { metadata: { name: "workspace-phi", namespace: "team-one" } },
                        { metadata: { name: "workspace-default" } },
                        { metadata: { name: "workspace-bad$(whoami)", namespace: "default" } },
                        { metadata: { name: "workspace-qwen", namespace: "default; whoami" } },
                    ],
                }),
                stderr: "",
            },
        });
        const show = sinon.stub(BasePanel.prototype, "show");
        const showErrorMessage = sinon.stub(vscode.window, "showErrorMessage");

        await aksKaitoManage({} as IActionContext, {});

        sinon.assert.calledOnceWithExactly(invoke, kubectl, "/tmp/kubeconfig", [
            "get",
            "workspace",
            "-A",
            "-o",
            "json",
        ]);
        const provider = show.firstCall.args[0] as KaitoManagePanelDataProvider;
        assert.deepStrictEqual(
            provider.getInitialState().models.map(({ name, namespace }) => ({ name, namespace })),
            [
                { name: "workspace-phi", namespace: "team-one" },
                { name: "workspace-default", namespace: "default" },
            ],
        );
        assert.strictEqual(showErrorMessage.callCount, 2);
    });

    it("does not create a terminal when the cluster returns the reported service-port payload", async () => {
        const invoke = sinon.stub(kubectlModule, "invokeKubectlCommandArgs");
        invoke.onFirstCall().resolves({ succeeded: true, result: { code: 0, stdout: "10.0.0.1", stderr: "" } });
        invoke.onSecondCall().resolves({
            succeeded: true,
            result: { code: 0, stdout: "8080&echo AKSC1RT_P3>P3.marker", stderr: "" },
        });

        const kubectl = {
            available: true,
            api: { invokeCommand: sinon.stub(), portForward: sinon.stub() },
        } as k8s.APIAvailable<k8s.KubectlV1>;
        const provider = new KaitoManagePanelDataProvider(
            "cluster",
            "subscription",
            "resource-group",
            kubectl,
            "/tmp/kubeconfig",
            [],
            undefined,
            {} as ReadyAzureSessionProvider,
        );

        sinon.stub(vscode.window, "showInputBox").resolves(undefined);
        const showErrorMessage = sinon.stub(vscode.window, "showErrorMessage");
        const createTerminal = sinon.stub(vscode.window, "createTerminal");
        const handler = provider.getMessageHandler({} as MessageSink<ToWebViewMsgDef>);

        handler.portForwardRequest({ modelName: "workspace-benign", namespace: "default" }, "portForwardRequest");
        await new Promise<void>((resolve) => setImmediate(resolve));

        assert.ok(showErrorMessage.calledOnceWith("Service 'workspace-benign' returned an invalid port."));
        assert.ok(createTerminal.notCalled, "hostile service-port output must not reach a terminal");
    });
});
