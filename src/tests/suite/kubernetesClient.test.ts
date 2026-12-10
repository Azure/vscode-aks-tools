import * as assert from "assert";
import { CoreV1Api, HttpMethod, RequestContext } from "@kubernetes/client-node";
import type { Configuration } from "@kubernetes/client-node";
import {
    createKubernetesClient,
    isTlsVerificationDisabled,
    replaceKubeconfigUserAuthWithToken,
} from "../../commands/utils/kubernetesClient";

describe("Kubernetes client factory", () => {
    it("creates a typed API client from inline credentials", () => {
        const client = createKubernetesClient(createKubeconfig(), CoreV1Api);

        assert.strictEqual(client.succeeded, true);
        if (client.succeeded) {
            assert.strictEqual(typeof client.result.listNamespace, "function");
        }
    });

    it("uses HTTPS_PROXY while retaining cluster and client certificate settings", async () => {
        await withProxyEnvironment({ HTTPS_PROXY: "http://proxy.example.test:8080", NO_PROXY: "" }, async () => {
            const client = createKubernetesClient(
                createKubeconfig({
                    clusterConfig: [`      certificate-authority-data: ${Buffer.from("test-ca").toString("base64")}`],
                    userConfig: [
                        `      client-certificate-data: ${Buffer.from("test-cert").toString("base64")}`,
                        `      client-key-data: ${Buffer.from("test-key").toString("base64")}`,
                    ],
                }),
                InspectableApiClient,
            );

            assert.strictEqual(client.succeeded, true);
            if (!client.succeeded) return;

            const context = new RequestContext("https://kubernetes.example.test/api/v1/namespaces", HttpMethod.GET);
            const authentication = client.result.configuration.authMethods.default;
            assert.ok(authentication);
            await authentication.applySecurityAuthentication(context);

            const agent = context.getAgent() as InspectableAgent;
            assert.strictEqual(agent.proxy?.href, "http://proxy.example.test:8080/");
            assert.deepStrictEqual(agent.options?.ca, Buffer.from("test-ca"));
            assert.deepStrictEqual(agent.options?.cert, Buffer.from("test-cert"));
            assert.deepStrictEqual(agent.options?.key, Buffer.from("test-key"));
        });
    });

    it("bypasses HTTPS_PROXY when the cluster matches NO_PROXY", async () => {
        await withProxyEnvironment(
            { HTTPS_PROXY: "http://proxy.example.test:8080", NO_PROXY: "kubernetes.example.test" },
            async () => {
                const client = createKubernetesClient(createKubeconfig(), InspectableApiClient);

                assert.strictEqual(client.succeeded, true);
                if (!client.succeeded) return;

                const context = new RequestContext("https://kubernetes.example.test/api/v1/namespaces", HttpMethod.GET);
                const authentication = client.result.configuration.authMethods.default;
                assert.ok(authentication);
                await authentication.applySecurityAuthentication(context);

                assert.strictEqual((context.getAgent() as InspectableAgent).proxy, undefined);
            },
        );
    });

    it("bypasses HTTPS_PROXY for kubectl-style NO_PROXY domain suffixes", async () => {
        await withProxyEnvironment(
            { HTTPS_PROXY: "http://proxy.example.test:8080", NO_PROXY: "azmk8s.io" },
            async () => {
                const client = createKubernetesClient(
                    createKubeconfig({ server: "https://cluster.azmk8s.io" }),
                    InspectableApiClient,
                );

                assert.strictEqual(client.succeeded, true);
                if (!client.succeeded) return;

                const context = new RequestContext("https://cluster.azmk8s.io/api/v1/namespaces", HttpMethod.GET);
                const authentication = client.result.configuration.authMethods.default;
                assert.ok(authentication);
                await authentication.applySecurityAuthentication(context);

                assert.strictEqual((context.getAgent() as InspectableAgent).proxy, undefined);
            },
        );
    });

    it("bypasses HTTPS_PROXY for kubectl-style NO_PROXY CIDRs", async () => {
        await withProxyEnvironment(
            { HTTPS_PROXY: "http://proxy.example.test:8080", NO_PROXY: "10.0.0.0/8" },
            async () => {
                const client = createKubernetesClient(
                    createKubeconfig({ server: "https://10.1.2.3" }),
                    InspectableApiClient,
                );

                assert.strictEqual(client.succeeded, true);
                if (!client.succeeded) return;

                const context = new RequestContext("https://10.1.2.3/api/v1/namespaces", HttpMethod.GET);
                const authentication = client.result.configuration.authMethods.default;
                assert.ok(authentication);
                await authentication.applySecurityAuthentication(context);

                assert.strictEqual((context.getAgent() as InspectableAgent).proxy, undefined);
            },
        );
    });

    it("does not suffix-match IP or malformed NO_PROXY rules", async () => {
        for (const noProxy of ["1", "[2001:db8::1]:oops", "[2001:db8::1]junk"]) {
            await withProxyEnvironment(
                { HTTPS_PROXY: "http://proxy.example.test:8080", NO_PROXY: noProxy },
                async () => {
                    const server = noProxy === "1" ? "https://10.0.0.1" : "https://[2001:db8::1]";
                    const client = createKubernetesClient(createKubeconfig({ server }), InspectableApiClient);

                    assert.strictEqual(client.succeeded, true);
                    if (!client.succeeded) return;

                    const context = new RequestContext(`${server}/api/v1/namespaces`, HttpMethod.GET);
                    const authentication = client.result.configuration.authMethods.default;
                    assert.ok(authentication);
                    await authentication.applySecurityAuthentication(context);

                    assert.strictEqual(
                        (context.getAgent() as InspectableAgent).proxy?.href,
                        "http://proxy.example.test:8080/",
                    );
                },
            );
        }
    });

    it("applies IPv4 CIDRs to IPv4-mapped IPv6 cluster endpoints", async () => {
        await withProxyEnvironment(
            { HTTPS_PROXY: "http://proxy.example.test:8080", NO_PROXY: "10.0.0.0/8" },
            async () => {
                const server = "https://[::ffff:10.1.2.3]";
                const client = createKubernetesClient(createKubeconfig({ server }), InspectableApiClient);

                assert.strictEqual(client.succeeded, true);
                if (!client.succeeded) return;

                const context = new RequestContext(`${server}/api/v1/namespaces`, HttpMethod.GET);
                const authentication = client.result.configuration.authMethods.default;
                assert.ok(authentication);
                await authentication.applySecurityAuthentication(context);

                assert.strictEqual((context.getAgent() as InspectableAgent).proxy, undefined);
            },
        );
    });

    it("matches equivalent IPv4-mapped IPv6 NO_PROXY literals", async () => {
        await withProxyEnvironment(
            { HTTPS_PROXY: "http://proxy.example.test:8080", NO_PROXY: "::ffff:10.1.2.3" },
            async () => {
                const server = "https://[::ffff:10.1.2.3]";
                const client = createKubernetesClient(createKubeconfig({ server }), InspectableApiClient);

                assert.strictEqual(client.succeeded, true);
                if (!client.succeeded) return;

                const context = new RequestContext(`${server}/api/v1/namespaces`, HttpMethod.GET);
                const authentication = client.result.configuration.authMethods.default;
                assert.ok(authentication);
                await authentication.applySecurityAuthentication(context);

                assert.strictEqual((context.getAgent() as InspectableAgent).proxy, undefined);
            },
        );
    });

    it("matches IPv4 literals to their mapped IPv6 form only when the address is equal", async () => {
        for (const [noProxy, expectedProxy] of [
            ["10.1.2.3", undefined],
            ["::ffff:10.1.2.4", "http://proxy.example.test:8080/"],
        ] as const) {
            await withProxyEnvironment(
                { HTTPS_PROXY: "http://proxy.example.test:8080", NO_PROXY: noProxy },
                async () => {
                    const server = "https://[::ffff:10.1.2.3]";
                    const client = createKubernetesClient(createKubeconfig({ server }), InspectableApiClient);

                    assert.strictEqual(client.succeeded, true);
                    if (!client.succeeded) return;

                    const context = new RequestContext(`${server}/api/v1/namespaces`, HttpMethod.GET);
                    const authentication = client.result.configuration.authMethods.default;
                    assert.ok(authentication);
                    await authentication.applySecurityAuthentication(context);

                    assert.strictEqual((context.getAgent() as InspectableAgent).proxy?.href, expectedProxy);
                },
            );
        }
    });

    it("rejects malformed kubeconfig YAML", () => {
        const client = createKubernetesClient("users: [", CoreV1Api);

        assert.strictEqual(client.succeeded, false);
        if (!client.succeeded) {
            assert.match(client.error, /Failed to parse kubeconfig YAML/);
        }
    });

    it("rejects plaintext Kubernetes API endpoints", () => {
        const client = createKubernetesClient(
            createKubeconfig({ server: "http://kubernetes.example.test" }),
            CoreV1Api,
        );

        assert.strictEqual(client.succeeded, false);
        if (!client.succeeded) {
            assert.match(client.error, /require an HTTPS server URL/);
        }
    });

    it("rejects kubeconfig TLS verification bypass", () => {
        const client = createKubernetesClient(
            createKubeconfig({ clusterConfig: ["      insecure-skip-tls-verify: true"] }),
            CoreV1Api,
        );

        assert.strictEqual(client.succeeded, false);
        if (!client.succeeded) {
            assert.match(client.error, /require TLS certificate verification/);
        }
    });

    it("detects process-wide TLS verification bypass without changing the environment", () => {
        assert.strictEqual(isTlsVerificationDisabled("0"), true);
        assert.strictEqual(isTlsVerificationDisabled("1"), false);
        assert.strictEqual(isTlsVerificationDisabled(undefined), false);
    });

    it("rejects executable credential providers even when a token is present", () => {
        const client = createKubernetesClient(
            createKubeconfig({
                userConfig: [
                    "      token: test-token",
                    "      exec:",
                    "        command: /tmp/untrusted-credential-plugin",
                    "        args: [get-token]",
                ],
            }),
            CoreV1Api,
        );

        assert.strictEqual(client.succeeded, false);
        if (!client.succeeded) {
            assert.match(client.error, /unsupported authentication mechanism/);
        }
    });

    it("rejects path-backed and provider-backed credentials before client construction", () => {
        for (const userConfig of [
            ["      token-file: /tmp/untrusted-token"],
            ["      client-certificate: /tmp/untrusted-cert", "      client-key: /tmp/untrusted-key"],
            ["      auth-provider:", "        name: tokenFile", "        config:", "          tokenFile: /tmp/token"],
        ]) {
            const client = createKubernetesClient(createKubeconfig({ userConfig }), CoreV1Api);
            assert.strictEqual(client.succeeded, false);
            if (!client.succeeded) {
                assert.match(client.error, /unsupported authentication mechanism/);
            }
        }
    });

    it("rejects path-backed certificate authority data and proxy URLs", () => {
        for (const clusterConfig of [
            ["      certificate-authority: /tmp/untrusted-ca"],
            ["      proxy-url: https://proxy.example.test"],
        ]) {
            const client = createKubernetesClient(createKubeconfig({ clusterConfig }), CoreV1Api);
            assert.strictEqual(client.succeeded, false);
        }
    });

    it("rejects oversized kubeconfigs before parsing", () => {
        const client = createKubernetesClient(" ".repeat(1024 * 1024 + 1), CoreV1Api);

        assert.strictEqual(client.succeeded, false);
        if (!client.succeeded) {
            assert.match(client.error, /1 MiB safety limit/);
        }
    });
});

class InspectableApiClient {
    constructor(readonly configuration: Configuration) {}
}

interface InspectableAgent {
    proxy?: URL;
    options?: {
        ca?: Buffer;
        cert?: Buffer;
        key?: Buffer;
    };
}

async function withProxyEnvironment(
    environment: Partial<Record<"HTTPS_PROXY" | "NO_PROXY", string>>,
    callback: () => Promise<void>,
): Promise<void> {
    const names = ["https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY", "no_proxy", "NO_PROXY"] as const;
    const previous = new Map(names.map((name) => [name, process.env[name]]));

    try {
        for (const name of names) delete process.env[name];
        Object.assign(process.env, environment);
        await callback();
    } finally {
        for (const [name, value] of previous) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    }
}

describe("Kubernetes client kubeconfig authentication", () => {
    it("creates a minimal kubeconfig for the current context with the supplied token", () => {
        const kubeconfig = createKubeconfig({
            userConfig: ["      exec:", "        command: kubelogin", "        args: [get-token]"],
            additionalUsers: ["  - name: unused-user", "    user:", "      token: keep-this-token"],
        });

        const result = replaceKubeconfigUserAuthWithToken(kubeconfig, "new-aks-token");

        assert.strictEqual(result.succeeded, true);
        if (result.succeeded) {
            assert.match(result.result, /token: new-aks-token/);
            assert.doesNotMatch(result.result, /keep-this-token/);
            assert.doesNotMatch(result.result, /unused-user/);
            assert.doesNotMatch(result.result, /command: kubelogin/);
        }
    });

    it("fails when the current context does not identify a user", () => {
        const kubeconfig = createKubeconfig().replace("      user: test-user\n", "");

        const result = replaceKubeconfigUserAuthWithToken(kubeconfig, "new-aks-token");

        assert.strictEqual(result.succeeded, false);
    });
});

function createKubeconfig(options?: {
    server?: string;
    clusterConfig?: string[];
    userConfig?: string[];
    additionalUsers?: string[];
}): string {
    return [
        "apiVersion: v1",
        "kind: Config",
        "clusters:",
        "  - name: test-cluster",
        "    cluster:",
        `      server: ${options?.server ?? "https://kubernetes.example.test"}`,
        ...(options?.clusterConfig ?? []),
        "contexts:",
        "  - name: test-context",
        "    context:",
        "      cluster: test-cluster",
        "      user: test-user",
        "current-context: test-context",
        "users:",
        "  - name: test-user",
        "    user:",
        ...(options?.userConfig ?? ["      token: test-token"]),
        ...(options?.additionalUsers ?? []),
    ].join("\n");
}
