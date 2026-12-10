# How to Release

1. Create a `publish-x.y.z` branch from the latest `main`.
2. Run `npm version x.y.z --no-git-tag-version` to update `package.json` and
   `package-lock.json`. Do not create a local tag.
3. Review the pinned third-party versions described below. Only update a pin after
   validating its platform assets or generated workflow on a real cluster.
4. Add `docs/book/src/release/whats-new-x.y.z.md`, remove the previous What's New
   page, and update the release links in `SUMMARY.md` and `release.md`.
5. Run the lint, test, documentation, production build, and packaging checks.
6. Open the release PR, get approval, and merge it.
7. Run the internal signed 1ES pipeline from the merged `main` branch with
   `publishVersion` set explicitly to `x.y.z`.

`CHANGELOG.md` is deprecated and must not receive new release entries. Reader-facing
release notes live in the What's New page and the GitHub Release.

## Pinned third-party versions

Two independent sets of external versions are baked into this extension. Both drift silently between releases and should be reviewed each cut.

### CLI binaries downloaded on demand

Defaults live in `package.json` under `contributes.configuration`. `azure.kubelogin.releaseTag` is the single source of truth for both the locally-downloaded kubelogin AND the `kubelogin-version` input in every generated GitHub Actions workflow — `workflowTemplate.ts` substitutes the setting value at generation time.

| Setting | Upstream repo | Consumed by |
|---|---|---|
| `azure.kubelogin.releaseTag` | [Azure/kubelogin](https://github.com/Azure/kubelogin/releases) | Local CLI download **and** substituted into generated workflows as `kubelogin-version` |
| `azure.kubectlgadget.releaseTag` | [inspektor-gadget/inspektor-gadget](https://github.com/inspektor-gadget/inspektor-gadget/releases) | Local `kubectl-gadget` download |
| `aks.drafttool.releaseTag` | [Azure/draft](https://github.com/Azure/draft/releases) | Local Draft binary download (skip tags with no uploaded assets — Draft occasionally publishes a tag before its assets) |
| `aks.retinatool.releaseTag` | [microsoft/retina](https://github.com/microsoft/retina/releases) | Local `kubectl-retina` download |
| `aks.aksmcpserver.releaseTag` | [Azure/aks-mcp](https://github.com/Azure/aks-mcp/releases) | Local AKS MCP server binary download |

```sh
for repo in Azure/kubelogin Azure/aks-mcp Azure/draft microsoft/retina inspektor-gadget/inspektor-gadget; do
  echo -n "$repo: "; gh api "repos/$repo/releases/latest" --jq '.tag_name'
done
```

Before bumping, verify the target release actually has uploaded platform assets (`curl -sI` on a representative download URL and expect `HTTP/2 200`).

### GitHub Actions pinned in workflow templates

The templates under `resources/yaml/*.template.yaml` pin these action majors. Major tags receive minor/patch fixes automatically — bumping is only needed when a new major ships. When bumping, update all template files that reference the action and the corresponding assertions in `src/tests/suite/containerAssist/workflowTemplate.test.ts`.

| Action | Upstream |
|---|---|
| `actions/checkout` | [actions/checkout](https://github.com/actions/checkout/releases) |
| `azure/login` | [Azure/login](https://github.com/Azure/login/releases) |
| `azure/use-kubelogin` | [Azure/use-kubelogin](https://github.com/Azure/use-kubelogin/releases) |
| `azure/aks-set-context` | [Azure/aks-set-context](https://github.com/Azure/aks-set-context/releases) |
| `Azure/k8s-deploy` | [Azure/k8s-deploy](https://github.com/Azure/k8s-deploy/releases) |

```sh
grep -h "uses:" resources/yaml/*.template.yaml | sort -u
for repo in actions/checkout Azure/login Azure/use-kubelogin Azure/aks-set-context Azure/k8s-deploy; do
  echo -n "$repo: "
  gh api "repos/$repo/releases" --jq \
    '[.[] | select(.prerelease==false and .draft==false)] | .[0].tag_name'
done
```

Skim the release notes of the target major before bumping. Recent Azure/* action majors have been pure Node.js runtime bumps (Node 20 → Node 24) and are safe. Watch for renamed/removed inputs or new required inputs.

**Do not bump a version without a smoke test** — generate a workflow via the extension, push it to a real branch on a real AKS cluster, and confirm the run succeeds. Bumping blindly is worse than staying pinned.

## Internal 1ES publish pipeline

Publishing is handled by `.azurepipelines/1es-pipeline.yml`, not by a public GitHub
Actions workflow. The pipeline uses internal Azure DevOps service connections to:

1. Install dependencies through Microsoft's package-feed proxy.
2. Build the extension and package the VSIX.
3. Generate and sign the extension manifest through ESRP.
4. Publish the signed VSIX to the Visual Studio Marketplace using Azure identity.
5. Create the version tag and GitHub Release, then attach the VSIX and signing files.

The `publishVersion` pipeline parameter controls the GitHub tag and release title; it
does not change the version embedded in the extension. Confirm that it exactly matches
the version in `package.json` before starting the pipeline.
