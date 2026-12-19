import * as assert from "assert";
import * as sinon from "sinon";
import {
    createGitHubReleaseAssetSha256Cache,
    getGitHubReleaseDownloadUrl,
} from "../../commands/utils/helper/githubReleaseDownloadHelper";

describe("GitHub release digest session cache", () => {
    afterEach(() => sinon.restore());

    const source = { owner: "Azure", repository: "kubelogin", displayName: "kubelogin" };
    function asset(tag = "v0.2.19", filename = "kubelogin-linux-amd64.zip", selectedSource = source) {
        const url = getGitHubReleaseDownloadUrl(selectedSource, tag, filename);
        assert.ok(url.succeeded);
        return { tag, filename, url: url.result };
    }
    function metadata(selected: ReturnType<typeof asset>, digest: unknown = `sha256:${"a".repeat(64)}`) {
        return new Response(
            JSON.stringify({
                tag_name: selected.tag,
                assets: [{ name: selected.filename, browser_download_url: selected.url, digest }],
            }),
        );
    }

    it("coalesces requests and reuses a verified digest while offline in the same session", async () => {
        const cached = createGitHubReleaseAssetSha256Cache();
        const selected = asset();
        let release!: (response: Response) => void;
        const fetchRelease = sinon.stub(globalThis, "fetch").returns(
            new Promise((resolve) => {
                release = resolve;
            }),
        );
        const first = cached(source, selected.tag, selected.filename, selected.url);
        const concurrent = cached(source, selected.tag, selected.filename, selected.url);
        sinon.assert.calledOnce(fetchRelease);
        release(metadata(selected));
        const expected = { succeeded: true, result: "a".repeat(64) };
        assert.deepStrictEqual(await first, expected);
        assert.deepStrictEqual(await concurrent, expected);
        fetchRelease.rejects(new Error("offline"));
        assert.deepStrictEqual(await cached(source, selected.tag, selected.filename, selected.url), expected);
        sinon.assert.calledOnce(fetchRelease);

        // A new extension-host session must establish trust again.
        const fresh = createGitHubReleaseAssetSha256Cache();
        assert.strictEqual((await fresh(source, selected.tag, selected.filename, selected.url)).succeeded, false);
        sinon.assert.calledTwice(fetchRelease);
    });

    it("separates sources, versions and assets and validates URLs even on warm hits", async () => {
        const cached = createGitHubReleaseAssetSha256Cache();
        const fetchRelease = sinon.stub(globalThis, "fetch");
        const otherSource = { ...source, owner: "microsoft", repository: "retina" };
        for (const [selectedSource, selected] of [
            [source, asset()],
            [source, asset("v0.2.20")],
            [source, asset("v0.2.19", "kubelogin-win-amd64.zip")],
            [otherSource, asset("v0.2.19", "kubelogin-linux-amd64.zip", otherSource)],
        ] as const) {
            fetchRelease.resolves(metadata(selected));
            assert.ok((await cached(selectedSource, selected.tag, selected.filename, selected.url)).succeeded);
        }
        assert.strictEqual(fetchRelease.callCount, 4);
        const selected = asset();
        assert.strictEqual(
            (await cached(source, selected.tag, selected.filename, "https://example.invalid/tool")).succeeded,
            false,
        );
        assert.strictEqual((await cached(source, "../v0.2.19", selected.filename, selected.url)).succeeded, false);
        assert.strictEqual(fetchRelease.callCount, 4);
    });

    it("does not cache failed or unverifiable metadata", async () => {
        const fetchRelease = sinon.stub(globalThis, "fetch");
        const selected = asset();
        for (const response of [
            new Response("rate limited", { status: 429 }),
            metadata(selected, null),
            metadata(selected, "sha256:invalid"),
        ]) {
            const cached = createGitHubReleaseAssetSha256Cache();
            fetchRelease.resolves(response);
            assert.strictEqual((await cached(source, selected.tag, selected.filename, selected.url)).succeeded, false);
            fetchRelease.resolves(metadata(selected));
            assert.ok((await cached(source, selected.tag, selected.filename, selected.url)).succeeded);
        }
        assert.strictEqual(fetchRelease.callCount, 6);
    });
});
