import { KubeConfig } from "@kubernetes/client-node";
import type { ApiConstructor, ApiType } from "@kubernetes/client-node";
import * as yaml from "js-yaml";
import { BlockList, isIP } from "net";
import { getProxyForUrl } from "proxy-from-env";
import { Errorable, failed, getErrorMessage } from "./errorable";

const maximumKubeconfigBytes = 1024 * 1024;

/**
 * Creates a typed Kubernetes API client from trusted in-memory kubeconfig YAML.
 *
 * Keep client construction here so features depend on Kubernetes APIs rather than
 * on how kubeconfig authentication and transport are initialized.
 */
export function createKubernetesClient<TClient extends ApiType>(
    kubeconfigYaml: string,
    apiClientType: ApiConstructor<TClient>,
): Errorable<TClient> {
    try {
        if (Buffer.byteLength(kubeconfigYaml, "utf8") > maximumKubeconfigBytes) {
            return { succeeded: false, error: "Kubeconfig is larger than the 1 MiB safety limit." };
        }

        const rawValidation = validateRawKubeConfig(kubeconfigYaml);
        if (failed(rawValidation)) return rawValidation;

        const kubeConfig = new KubeConfig();
        kubeConfig.loadFromString(kubeconfigYaml);

        const validation = validateKubeConfig(kubeConfig);
        if (failed(validation)) return validation;

        const cluster = kubeConfig.getCurrentCluster();
        const proxyUrl = cluster ? getKubernetesProxyForUrl(cluster.server) : "";
        if (cluster && proxyUrl) {
            kubeConfig.clusters = kubeConfig.clusters.map((entry) =>
                entry === cluster ? { ...entry, proxyUrl } : entry,
            );
        }

        return { succeeded: true, result: kubeConfig.makeApiClient(apiClientType) };
    } catch (error) {
        return {
            succeeded: false,
            error: `Failed to create Kubernetes API client: ${getErrorMessage(error)}`,
        };
    }
}

function getKubernetesProxyForUrl(serverUrl: string): string {
    const noProxy = getProxyEnvironmentValue("no_proxy");
    if (!noProxy) return getProxyForUrl(serverUrl);
    if (matchesKubernetesNoProxy(serverUrl, noProxy)) return "";

    const protocol = new URL(serverUrl).protocol.slice(0, -1);
    const proxy = getProxyEnvironmentValue(`${protocol}_proxy`) || getProxyEnvironmentValue("all_proxy");
    return proxy && !proxy.includes("://") ? `${protocol}://${proxy}` : proxy;
}

function matchesKubernetesNoProxy(serverUrl: string, noProxy: string): boolean {
    const url = new URL(serverUrl);
    const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const normalizedIp = normalizeIpAddress(hostname);
    const port = url.port || (url.protocol === "https:" ? "443" : url.protocol === "http:" ? "80" : "");

    return noProxy.split(/[,\s]+/).some((entry) => {
        const rule = entry.trim().toLowerCase();
        if (!rule) return false;
        if (rule === "*") return true;

        const cidrSeparator = rule.lastIndexOf("/");
        if (cidrSeparator > 0) {
            return matchesCidr(hostname, rule.slice(0, cidrSeparator), rule.slice(cidrSeparator + 1));
        }

        const parsedRule = splitNoProxyHostAndPort(rule);
        if (!parsedRule) return false;
        const { host: ruleHost, port: rulePort } = parsedRule;
        if (rulePort && rulePort !== port) return false;
        if (!ruleHost) return false;
        if (normalizedIp) return normalizedIp === normalizeIpAddress(ruleHost);
        if (ruleHost.startsWith("*.")) return hostname.endsWith(ruleHost.slice(1));
        if (ruleHost.startsWith(".")) return hostname.endsWith(ruleHost);
        if (ruleHost.startsWith("*")) return false;

        return hostname === ruleHost || hostname.endsWith(`.${ruleHost}`);
    });
}

function normalizeIpAddress(address: string): string | undefined {
    const version = isIP(address);
    if (version === 0) return undefined;
    if (version === 4) return address;

    try {
        const url = new URL(`https://[${address}]`);
        const normalized = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
        const mappedIpv4 = normalized.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
        if (!mappedIpv4) return normalized;

        const high = Number.parseInt(mappedIpv4[1], 16);
        const low = Number.parseInt(mappedIpv4[2], 16);
        return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
    } catch {
        return undefined;
    }
}

function getProxyEnvironmentValue(name: string): string {
    return process.env[name.toLowerCase()] || process.env[name.toUpperCase()] || "";
}

function matchesCidr(hostname: string, network: string, prefixText: string): boolean {
    const version = isIP(network);
    const hostnameVersion = isIP(hostname);
    if (
        version === 0 ||
        hostnameVersion === 0 ||
        (hostnameVersion !== version && !(version === 4 && hostnameVersion === 6)) ||
        !/^\d+$/.test(prefixText)
    ) {
        return false;
    }

    const prefix = Number(prefixText);
    if (prefix > (version === 4 ? 32 : 128)) return false;

    try {
        const family = version === 4 ? "ipv4" : "ipv6";
        const blockList = new BlockList();
        blockList.addSubnet(network, prefix, family);
        return blockList.check(hostname, hostnameVersion === 6 ? "ipv6" : family);
    } catch {
        return false;
    }
}

function splitNoProxyHostAndPort(rule: string): { host: string; port?: string } | undefined {
    if (rule.startsWith("[")) {
        const closingBracket = rule.indexOf("]");
        if (closingBracket < 0) return undefined;

        const host = rule.slice(1, closingBracket);
        const suffix = rule.slice(closingBracket + 1);
        if (!suffix) return { host };

        const port = suffix.match(/^:(\d+)$/)?.[1];
        return port ? { host, port } : undefined;
    }

    const portMatch = rule.match(/^([^:]+):(\d+)$/);
    return portMatch ? { host: portMatch[1], port: portMatch[2] } : { host: rule };
}

export function replaceKubeconfigUserAuthWithToken(kubeconfigYaml: string, token: string): Errorable<string> {
    if (Buffer.byteLength(kubeconfigYaml, "utf8") > maximumKubeconfigBytes) {
        return { succeeded: false, error: "Kubeconfig is larger than the 1 MiB safety limit." };
    }
    if (!token) {
        return { succeeded: false, error: "Kubernetes access token is empty." };
    }

    const parsed = parseKubeconfigYaml(kubeconfigYaml);
    if (failed(parsed)) return parsed;

    const entries = getCurrentKubeconfigEntries(parsed.result);
    if (failed(entries)) return entries;

    return {
        succeeded: true,
        result: yaml.dump({
            apiVersion: "v1",
            kind: "Config",
            clusters: [entries.result.currentCluster],
            contexts: [entries.result.currentContext],
            "current-context": entries.result.currentContextName,
            users: [{ name: entries.result.userName, user: { token } }],
        }),
    };
}

/** Normalizes duplicate auth only in kubeconfigs retrieved directly from the trusted AKS ARM API. */
export function normalizeArmKubeconfigUserAuth(kubeconfigYaml: string): Errorable<string> {
    if (Buffer.byteLength(kubeconfigYaml, "utf8") > maximumKubeconfigBytes) {
        return { succeeded: false, error: "Kubeconfig is larger than the 1 MiB safety limit." };
    }

    const parsed = parseKubeconfigYaml(kubeconfigYaml);
    if (failed(parsed)) return parsed;

    const entries = getCurrentKubeconfigEntries(parsed.result);
    if (failed(entries)) return entries;

    const user = entries.result.currentUser.user;
    if (!isRecord(user)) {
        return { succeeded: false, error: "Kubeconfig current user does not define authentication details." };
    }

    const token = user.token;
    const certificateData = user["client-certificate-data"];
    const keyData = user["client-key-data"];
    if (
        typeof token !== "string" ||
        token.length === 0 ||
        typeof certificateData !== "string" ||
        certificateData.length === 0 ||
        typeof keyData !== "string" ||
        keyData.length === 0
    ) {
        return { succeeded: true, result: kubeconfigYaml };
    }

    // Non-AAD AKS credentials can contain the same identity as both a client certificate and a bearer token.
    const normalizedUser = { ...user };
    delete normalizedUser.token;
    entries.result.currentUser.user = normalizedUser;

    return { succeeded: true, result: yaml.dump(parsed.result) };
}

interface CurrentKubeconfigEntries {
    currentContextName: string;
    currentCluster: Record<string, unknown>;
    currentContext: Record<string, unknown>;
    currentUser: Record<string, unknown>;
    userName: string;
}

function getCurrentKubeconfigEntries(rawConfig: Record<string, unknown>): Errorable<CurrentKubeconfigEntries> {
    const currentContextName = rawConfig["current-context"];
    const clusters = rawConfig.clusters;
    const contexts = rawConfig.contexts;
    const users = rawConfig.users;
    if (
        typeof currentContextName !== "string" ||
        !Array.isArray(clusters) ||
        !Array.isArray(contexts) ||
        !Array.isArray(users)
    ) {
        return { succeeded: false, error: "Kubeconfig does not define a current context and user." };
    }

    const currentContext = contexts.find(
        (entry) => isRecord(entry) && entry.name === currentContextName && isRecord(entry.context),
    );
    const contextDetails =
        isRecord(currentContext) && isRecord(currentContext.context) ? currentContext.context : undefined;
    const clusterName = contextDetails?.cluster;
    const userName = contextDetails?.user;
    if (typeof clusterName !== "string" || typeof userName !== "string") {
        return { succeeded: false, error: "Kubeconfig current context does not identify a cluster and user." };
    }

    const currentCluster = clusters.find((entry) => isRecord(entry) && entry.name === clusterName);
    const currentUser = users.find((entry) => isRecord(entry) && entry.name === userName);
    if (!isRecord(currentCluster) || !isRecord(currentUser) || !isRecord(currentContext)) {
        return { succeeded: false, error: "Kubeconfig does not define the current context cluster and user." };
    }

    return {
        succeeded: true,
        result: { currentContextName, currentCluster, currentContext, currentUser, userName },
    };
}

function validateKubeConfig(kubeConfig: KubeConfig): Errorable<void> {
    const cluster = kubeConfig.getCurrentCluster();
    if (!cluster) {
        return { succeeded: false, error: "Kubeconfig does not have an active cluster." };
    }

    let serverUrl: URL;
    try {
        serverUrl = new URL(cluster.server);
    } catch {
        return { succeeded: false, error: "Kubeconfig contains an invalid API server URL." };
    }
    if (serverUrl.protocol !== "https:") {
        return { succeeded: false, error: "Kubernetes API clients require an HTTPS server URL." };
    }
    if (serverUrl.username || serverUrl.password) {
        return { succeeded: false, error: "Kubernetes API server URLs cannot contain credentials." };
    }
    if (cluster.skipTLSVerify) {
        return { succeeded: false, error: "Kubernetes API clients require TLS certificate verification." };
    }
    if (isTlsVerificationDisabled(process.env.NODE_TLS_REJECT_UNAUTHORIZED)) {
        return {
            succeeded: false,
            error: "Kubernetes API clients cannot run while NODE_TLS_REJECT_UNAUTHORIZED disables TLS verification.",
        };
    }

    const user = kubeConfig.getCurrentUser();
    if (user?.exec || user?.authProvider || user?.certFile || user?.keyFile || user?.username || user?.password) {
        return { succeeded: false, error: "Kubeconfig uses an unsupported authentication mechanism." };
    }
    const hasToken = typeof user?.token === "string" && user.token.length > 0;
    const hasClientCertificate = typeof user?.certData === "string" && typeof user.keyData === "string";
    if (hasToken === hasClientCertificate) {
        return { succeeded: false, error: "Kubeconfig must contain exactly one supported authentication mechanism." };
    }

    return { succeeded: true, result: undefined };
}

export function isTlsVerificationDisabled(value: string | undefined): boolean {
    return value === "0";
}

function validateRawKubeConfig(kubeconfigYaml: string): Errorable<void> {
    const parsed = parseKubeconfigYaml(kubeconfigYaml);
    if (failed(parsed)) return parsed;
    const rawConfig = parsed.result;

    const clusters = rawConfig.clusters;
    if (clusters !== undefined && !Array.isArray(clusters)) {
        return { succeeded: false, error: "Kubeconfig clusters must be an array." };
    }
    for (const entry of clusters ?? []) {
        if (!isRecord(entry) || !isRecord(entry.cluster)) {
            return { succeeded: false, error: "Kubeconfig contains an invalid cluster entry." };
        }
        if ("certificate-authority" in entry.cluster) {
            return { succeeded: false, error: "Kubeconfig must contain inline certificate authority data." };
        }
        if ("proxy-url" in entry.cluster) {
            return { succeeded: false, error: "Kubeconfig proxy URLs are not supported." };
        }
    }

    const users = rawConfig.users;
    if (users !== undefined && !Array.isArray(users)) {
        return { succeeded: false, error: "Kubeconfig users must be an array." };
    }
    for (const entry of users ?? []) {
        if (!isRecord(entry) || !isRecord(entry.user)) {
            return { succeeded: false, error: "Kubeconfig contains an invalid user entry." };
        }

        const user = entry.user;
        const supportedFields = new Set(["token", "client-certificate-data", "client-key-data"]);
        if (Object.keys(user).some((field) => !supportedFields.has(field))) {
            return { succeeded: false, error: "Kubeconfig uses an unsupported authentication mechanism." };
        }

        if (user.token !== undefined && typeof user.token !== "string") {
            return { succeeded: false, error: "Kubeconfig contains an invalid inline token." };
        }
        const certificateData = user["client-certificate-data"];
        const keyData = user["client-key-data"];
        if (
            (certificateData !== undefined && typeof certificateData !== "string") ||
            (keyData !== undefined && typeof keyData !== "string") ||
            (certificateData === undefined) !== (keyData === undefined)
        ) {
            return { succeeded: false, error: "Kubeconfig must contain a complete inline client certificate." };
        }
        const hasToken = typeof user.token === "string" && user.token.length > 0;
        const hasClientCertificate = typeof certificateData === "string" && typeof keyData === "string";
        if (hasToken === hasClientCertificate) {
            return {
                succeeded: false,
                error: "Kubeconfig must contain exactly one supported authentication mechanism.",
            };
        }
    }

    return { succeeded: true, result: undefined };
}

function parseKubeconfigYaml(kubeconfigYaml: string): Errorable<Record<string, unknown>> {
    let rawConfig: unknown;
    try {
        rawConfig = yaml.load(kubeconfigYaml);
    } catch (error) {
        return { succeeded: false, error: `Failed to parse kubeconfig YAML: ${getErrorMessage(error)}` };
    }

    return isRecord(rawConfig)
        ? { succeeded: true, result: rawConfig }
        : { succeeded: false, error: "Kubeconfig must contain a YAML object." };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}
