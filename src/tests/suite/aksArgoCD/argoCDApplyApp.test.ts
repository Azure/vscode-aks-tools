import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";
import * as k8s from "vscode-kubernetes-tools-api";
import * as vscode from "vscode";
import { IActionContext } from "@microsoft/vscode-azext-utils";
import {
    parseArgoCDPort,
    detectArgoCDConfiguredPort,
    parseGitHubRepoUrl,
    argoCDApplyApp,
    argoCDPostApplyActions,
} from "../../../commands/aksArgoCD/argoCDApplyApp";
import * as kubectlModule from "../../../commands/utils/kubectl";
import * as clusters from "../../../commands/utils/clusters";

const unsupportedRepoUrls = [
    "https://untrusted.example/github.com/victim-org/private-config.git",
    "https://evil-github.com/victim-org/private-config.git",
    "https://github.com@untrusted.example/github.com/victim-org/private-config.git",
    "http://github.com/victim-org/private-config.git",
    "https://github.com.evil.example/victim-org/private-config.git",
    "https://github.com/victim-org/private-config.git/",
    "https://github.com/victim-org/private-config/",
];

describe("Argo CD GitHub repository URLs", () => {
    it("recognizes supported HTTPS and SSH identities", () => {
        for (const [url, transport] of [
            ["https://github.com/my-org/my.repo", "https"],
            [" HTTPS://GITHUB.COM/my-org/my.repo.git ", "https"],
            ["https://github.com/my-org/my.repo.GIT", "https"],
            ["https://github.com/my-org/my.repo.Git", "https"],
            ["git@github.com:my-org/my.repo.git", "ssh"],
            ["git@github.com:my-org/my.repo.GIT", "ssh"],
            ["ssh://git@github.com/my-org/my.repo.Git", "ssh"],
            ["ssh://git@github.com:22/my-org/my.repo.git", "ssh"],
            ["ssh://github.com/my-org/my.repo", "ssh"],
            ["ssh://git@GITHUB.COM/my-org/my.repo.git", "ssh"],
            ["ssh://git@GitHub.Com:22/my-org/my.repo.git", "ssh"],
        ]) {
            assert.deepStrictEqual(
                parseGitHubRepoUrl(url),
                {
                    owner: "my-org",
                    repoSlug: "my.repo",
                    transport,
                    canonicalHttpsUrl: "https://github.com/my-org/my.repo.git",
                },
                url,
            );
        }
    });

    it("rejects spoofed hosts, unsafe schemes, and URL normalization ambiguities", () => {
        for (const url of [
            ...unsupportedRepoUrls,
            "https://git@github.com/org/repo",
            "https://github.com:443/org/repo",
            "https://github.com/org/repo?x=1",
            "https://github.com/org/repo#fragment",
            "https://github.com/org/repo?",
            "https://github.com/org/repo#",
            "https://github.com/org/../repo",
            "https://github.com/extra/../org/repo",
            "https://github.com/org/%2e%2e",
            "https://github.com/org/repo%2fextra",
            "https://github.com/org/repo/extra",
            "https://github.com/org/.git",
            "https://github.com/org/.GIT",
            "https://github.com/org/..Git",
            "https://github.com/org/...GIT",
            "https://github.com/org/..",
            "https://github.com/org/repo//",
            "https://github.com/invalid.owner/repo",
            "https://github.com/_org/repo",
            "https://github.com/org_/repo",
            `https://github.com/${"a".repeat(35)}_octo/repo`,
            "https://github.com/-org/repo",
            "https://git\nhub.com/org/repo",
            "https://github.com\\org/repo",
            "git@evil-github.com:org/repo",
            "ssh://git@github.com:2222/org/repo",
            "ssh://user:password@github.com/org/repo",
            "git://github.com/org/repo",
            "github.com/org/repo",
            "",
            undefined,
            {},
        ]) {
            assert.strictEqual(parseGitHubRepoUrl(url), undefined, String(url));
        }
    });

    it("accepts managed-user owners within the 39-character limit", () => {
        for (const owner of ["mona-cat_octo", `${"a".repeat(34)}_octo`]) {
            for (const [url, transport] of [
                [`https://github.com/${owner}/private-config.git`, "https"],
                [`ssh://git@github.com/${owner}/private-config.git`, "ssh"],
            ]) {
                assert.deepStrictEqual(parseGitHubRepoUrl(url), {
                    owner,
                    repoSlug: "private-config",
                    transport,
                    canonicalHttpsUrl: `https://github.com/${owner}/private-config.git`,
                });
            }
        }
    });
});

describe("Argo CD GitHub credential destination", () => {
    let tempDir: string;
    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "argocd-url-test-"));
    });
    afterEach(() => {
        sinon.restore();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    function setup(repoURL: string) {
        const api = { invokeCommand: sinon.stub().resolves({ code: 0, stdout: "test-context", stderr: "" }) };
        const kubectl = { available: true, api } as unknown as k8s.APIAvailable<k8s.KubectlV1>;
        sinon.stub(k8s.extension.kubectl, "v1").value(Promise.resolve(kubectl));
        sinon.stub(clusters, "getAuthenticatedKubeconfigYaml").resolves({ succeeded: true, result: "test-config" });
        const uri = vscode.Uri.file(path.join(tempDir, "application.yaml"));
        sinon.stub(vscode.window, "activeTextEditor").value({ document: { uri } });
        fs.writeFileSync(
            uri.fsPath,
            JSON.stringify({
                apiVersion: "argoproj.io/v1alpha1",
                kind: "Application",
                metadata: { name: "test" },
                spec: { source: { repoURL } },
            }),
        );
        const session = sinon.stub(vscode.authentication, "getSession").resolves({
            id: "test",
            accessToken: "sentinel-oauth",
            scopes: ["repo"],
            account: { id: "test", label: "user" },
        });
        // Each probe needs its own response body.
        const fetch = sinon
            .stub(globalThis, "fetch")
            .callsFake(async () => new Response(JSON.stringify({ private: true, id: 123 })));
        const info = sinon
            .stub(vscode.window, "showInformationMessage")
            .callsFake(async (_message, ...items) => items.find((item) => typeof item === "string") as never);
        const input = sinon.stub(vscode.window, "showInputBox").resolves("sentinel-pat");
        const open = sinon.stub(vscode.env, "openExternal").resolves(true);
        const pick = sinon.stub(vscode.window, "showQuickPick").resolves(undefined);
        const invoke = sinon.stub(kubectlModule, "invokeKubectlCommandArgs").resolves({
            succeeded: true,
            result: { code: 0, stdout: "namespace/argocd", stderr: "" },
        });
        return { kubectl, uri, session, fetch, info, input, open, pick, invoke };
    }

    for (const standalone of [false, true]) {
        for (const url of unsupportedRepoUrls) {
            it(`rejects credential setup for ${url} (${standalone ? "standalone" : "apply"})`, async () => {
                const s = setup(url);
                if (standalone) await argoCDPostApplyActions();
                else await argoCDApplyApp({} as IActionContext, s.uri);
                sinon.assert.notCalled(s.session);
                sinon.assert.notCalled(s.fetch);
                sinon.assert.notCalled(s.input);
                const items = s.pick.firstCall.args[0] as Array<vscode.QuickPickItem & { id: string }>;
                assert.ok(!items.some((item) => item.id === "connect_repo"));
                assert.ok(!s.invoke.args.some((call) => call[2][0] === "create"));
            });
        }
    }

    it("revalidates the destination even if a programmatic caller supplies private visibility", async () => {
        const s = setup(unsupportedRepoUrls[0]);
        s.pick.onFirstCall().resolves({ id: "connect_repo", label: "Connect repository" } as vscode.QuickPickItem);
        await argoCDPostApplyActions(
            undefined,
            s.kubectl,
            "/tmp/config",
            "cluster",
            "app",
            unsupportedRepoUrls[0],
            "admin-password",
            "private",
        );
        sinon.assert.notCalled(s.session);
        sinon.assert.notCalled(s.input);
        sinon.assert.notCalled(s.invoke);
    });

    for (const suffix of ["", ".GIT", ".Git"]) {
        it(`creates canonical HTTPS credentials for a source with suffix '${suffix}'`, async () => {
            const s = setup(`https://github.com/victim-org/private-config${suffix}`);
            s.pick.onFirstCall().resolves({ id: "connect_repo", label: "Connect repository" } as vscode.QuickPickItem);
            await argoCDPostApplyActions();
            sinon.assert.calledTwice(s.fetch);
            assert.ok(s.fetch.args.every(([url]) => url === "https://api.github.com/repos/victim-org/private-config"));
            const destination = "https://github.com/victim-org/private-config.git";
            assert.ok(s.info.firstCall.args[0].includes(destination));
            assert.ok(s.input.firstCall.args[0]?.prompt?.includes(destination));
            const create = s.invoke.args.find((call) => call[2][0] === "create");
            assert.ok(create);
            const options = create[4];
            assert.strictEqual(options?.sensitiveStdin, true);
            assert.deepStrictEqual(JSON.parse(options?.stdin ?? "").stringData, {
                type: "git",
                url: destination,
                username: "user",
                password: "sentinel-pat",
            });
        });
    }

    it("does not collect or register a PAT after cancelling confirmation", async () => {
        const s = setup("https://github.com/org/repo");
        s.pick.onFirstCall().resolves({ id: "connect_repo", label: "Connect repository" } as vscode.QuickPickItem);
        s.info.resolves(undefined);
        await argoCDPostApplyActions();
        sinon.assert.notCalled(s.input);
        sinon.assert.notCalled(s.open);
        assert.ok(!s.invoke.args.some((call) => call[2][0] === "create"));
    });

    it("probes and registers HTTPS credentials for a managed-user repository", async () => {
        const destination = "https://github.com/mona-cat_octo/private-config.git";
        const s = setup(destination);
        s.pick.onFirstCall().resolves({ id: "connect_repo", label: "Connect repository" } as vscode.QuickPickItem);
        await argoCDPostApplyActions();
        sinon.assert.calledTwice(s.fetch);
        assert.ok(s.fetch.args.every(([url]) => url === "https://api.github.com/repos/mona-cat_octo/private-config"));
        const create = s.invoke.args.find((call) => call[2][0] === "create");
        assert.ok(create);
        assert.strictEqual(JSON.parse(create[4]?.stdin ?? "").stringData.url, destination);
    });

    it("does not offer an HTTPS PAT for an SSH Application source", async () => {
        const s = setup("ssh://git@GITHUB.COM/org/repo.git");
        await argoCDPostApplyActions();
        sinon.assert.calledOnce(s.fetch);
        const items = s.pick.firstCall.args[0] as Array<vscode.QuickPickItem & { id: string }>;
        assert.ok(!items.some((item) => item.id === "connect_repo"));
        sinon.assert.notCalled(s.input);
    });
});

/**
 * Builds a fake kubectl whose `argocd-cm` reads return the supplied values.
 *
 * `detectArgoCDConfiguredPort` issues one jsonpath query per key, so dispatch on
 * whether the arguments ask for `global.domain` or `url`.
 */
function fakeKubectl(data: { url?: string; globalDomain?: string }): k8s.APIAvailable<k8s.KubectlV1> {
    sinon.stub(kubectlModule, "invokeKubectlCommandArgs").callsFake(async (_api, _config, args) => ({
        succeeded: true,
        result: {
            code: 0,
            stdout: args.join(" ").includes("global") ? (data.globalDomain ?? "") : (data.url ?? ""),
            stderr: "",
        },
    }));
    return {
        available: true,
        api: {},
    } as unknown as k8s.APIAvailable<k8s.KubectlV1>;
}

describe("argoCDApplyApp — parseArgoCDPort", () => {
    it("parses a port from a full https URL", () => {
        assert.strictEqual(parseArgoCDPort("https://localhost:9000"), 9000);
    });

    it("parses a port from a full http URL", () => {
        assert.strictEqual(parseArgoCDPort("http://localhost:8081"), 8081);
    });

    it("parses a port from a bare host:port value, the form global.domain uses", () => {
        assert.strictEqual(parseArgoCDPort("localhost:9000"), 9000);
    });

    it("parses a port from a real hostname with a port", () => {
        assert.strictEqual(parseArgoCDPort("argocd.example.com:8443"), 8443);
    });

    it("ignores a trailing path when extracting the port", () => {
        assert.strictEqual(parseArgoCDPort("https://localhost:9000/argocd"), 9000);
    });

    it("strips surrounding quotes (jsonpath output)", () => {
        assert.strictEqual(parseArgoCDPort('"https://localhost:9000"'), 9000);
    });

    it("returns undefined when there is no explicit port (URL)", () => {
        assert.strictEqual(parseArgoCDPort("https://localhost"), undefined);
    });

    it("returns undefined when there is no explicit port (bare host)", () => {
        assert.strictEqual(parseArgoCDPort("argocd.example.com"), undefined);
    });

    it("returns undefined for empty / undefined input", () => {
        assert.strictEqual(parseArgoCDPort(""), undefined);
        assert.strictEqual(parseArgoCDPort(undefined), undefined);
    });

    it("returns undefined for an out-of-range port", () => {
        assert.strictEqual(parseArgoCDPort("localhost:70000"), undefined);
        assert.strictEqual(parseArgoCDPort("localhost:0"), undefined);
    });
});

describe("argoCDApplyApp — detectArgoCDConfiguredPort", () => {
    const KUBECONFIG = "/tmp/kubeconfig";
    afterEach(() => sinon.restore());

    it("prefers the port from argocd-cm 'url'", async () => {
        const port = await detectArgoCDConfiguredPort(fakeKubectl({ url: "https://localhost:9000" }), KUBECONFIG);
        assert.strictEqual(port, 9000);
    });

    it("falls back to 'global.domain' when 'url' is not set", async () => {
        const port = await detectArgoCDConfiguredPort(fakeKubectl({ globalDomain: "localhost:9443" }), KUBECONFIG);
        assert.strictEqual(port, 9443);
    });

    it("falls back to 'global.domain' when 'url' carries no explicit port", async () => {
        const port = await detectArgoCDConfiguredPort(
            fakeKubectl({ url: "https://argocd.example.com", globalDomain: "argocd.example.com:8443" }),
            KUBECONFIG,
        );
        assert.strictEqual(port, 8443);
    });

    it("defaults to 8080 when neither key is configured", async () => {
        assert.strictEqual(await detectArgoCDConfiguredPort(fakeKubectl({}), KUBECONFIG), 8080);
    });
});
