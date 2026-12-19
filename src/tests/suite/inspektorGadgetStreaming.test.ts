import * as assert from "assert";
import * as sinon from "sinon";
import * as vscode from "vscode";
import { throwError } from "rxjs";
import { ClusterOperations } from "../../commands/aksInspektorGadget/clusterOperations";
import { TraceWatcher } from "../../commands/aksInspektorGadget/traceWatcher";
import { OutputStream } from "../../commands/utils/commands";
import { InspektorGadgetDataProvider } from "../../panels/InspektorGadgetPanel";
import { MessageSink } from "../../webview-contract/messaging";
import { NamespaceSelection, ToWebViewMsgDef } from "../../webview-contract/webviewDefinitions/inspektorGadget";

describe("Inspektor Gadget streaming error reporting", () => {
    afterEach(() => sinon.restore());

    for (const asynchronous of [false, true]) {
        it(`shows ${asynchronous ? "observable" : "startup"} failures to the user`, async () => {
            const message = asynchronous ? "kubectl returned status code 7: Forbidden" : "Verified plugin unavailable";
            const operations = {
                watchTrace: async () =>
                    asynchronous
                        ? {
                              succeeded: true as const,
                              result: new OutputStream(
                                  () => {},
                                  throwError(() => new Error(message)),
                              ),
                          }
                        : { succeeded: false as const, error: message },
            } as unknown as ClusterOperations;
            const watcher = new TraceWatcher(operations, "cluster");
            const provider = new InspektorGadgetDataProvider(operations, "cluster", watcher);
            const postRunTraceResponse = sinon.spy();
            const webview = { postRunTraceResponse } as unknown as MessageSink<ToWebViewMsgDef>;
            const showError = sinon.stub(vscode.window, "showErrorMessage");
            try {
                await provider.getMessageHandler(webview).runStreamingTraceRequest(
                    {
                        traceId: 1,
                        arguments: {
                            gadgetCategory: "trace",
                            gadgetResource: "dns",
                            filters: { namespace: NamespaceSelection.Default },
                        },
                    },
                    "runStreamingTraceRequest",
                );
                sinon.assert.calledOnce(showError);
                assert.strictEqual(showError.firstCall.args[0], message);
                sinon.assert.notCalled(postRunTraceResponse);
            } finally {
                watcher.dispose();
            }
        });
    }
});
