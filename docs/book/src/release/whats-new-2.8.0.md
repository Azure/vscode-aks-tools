# What's New in 2.8.0

Everything added since `2.7.0`. Full release history is on the
[GitHub Releases](https://github.com/Azure/vscode-aks-tools/releases) page.

This release makes cluster operations safer and more dependable. It adds a direct
path from cluster creation to kubeconfig, improves creation and properties recovery,
moves Container Assist namespace discovery to the Kubernetes API, and removes local
shell interpretation from kubectl operations.

## Safer kubectl execution

Extension-owned kubectl operations now launch the executable directly and pass each
argument separately instead of assembling command strings for a local shell. This
hardens Argo CD, Azure Service Operator, Eraser, Inspektor Gadget, KAITO, manifest
deployment, Retina, TCP dump, and the Run Kubectl Commands panel.

- **Values are treated as data.** Cluster names, object names, file paths, manifest
  content, and KAITO query payloads cannot be reinterpreted as shell syntax.
- **Sensitive values are protected.** Argo CD repository credentials are delivered
  over standard input, and sensitive arguments are redacted from logs and errors.
- **Interactive authentication still works.** Device-login prompts remain visible,
  and active kubectl processes are cleaned up when the extension shuts down.
- **Capture paths can contain spaces.** Retina and TCP dump downloads no longer need
  the path restriction introduced in `2.7.0`.

See [Run Kubectl Commands](../features/run-kubectl-command.md),
[Retina Distributed Capture](../features/retina-capture.md), and
[Collect TCP Dumps](../features/tcp-dumps.md).

## More dependable cluster lifecycle experiences

- **Merge after creation.** The cluster-creation success page now offers **Merge into
  Kubeconfig**, so the new cluster can be used without returning to the tree first.
- **Resilient creation status.** Transient status failures are retried, deployment
  details and the Azure Portal link remain visible, and empty service errors receive
  useful fallback text.
- **Cluster details stay visible.** The creation form keeps the selected name,
  resource group, region, and configuration while deployment is in progress.
- **Show Properties handles partial data.** Core cluster information remains available
  when upgrade-profile data is missing or malformed. Unknown values are identified,
  unsafe actions are hidden, and failed loads offer a retry.

See [Merge and Save Into Kubeconfig](../features/merge-save-kubeconfig.md) and
[Show Properties and Create Cluster](../features/show-properties-azureportal-start-stop.md).

## Container Assist namespace discovery

Container Assist now gets credentials for the selected AKS cluster and lists namespaces
through the Kubernetes API. Namespace selection no longer depends on a working local
kubectl executable. Requests are bounded by time, page, and result limits; namespace
names are validated; environment proxy exclusions are honored; and the existing
managed-namespace fallback remains available when Kubernetes RBAC returns `403`.

Credentials are kept in memory. Managed Microsoft Entra clusters receive an in-memory
token instead of a token-bearing kubeconfig being written to disk.

See [Container Assist Azure Resources and Permissions](../features/container-assist-azure-resources.md).

## Secure tool downloads

Downloaded tool archives now use tar v8 and fail closed on malformed or truncated
archives, links, duplicate targets, excessive size or entry counts, and suspicious
compression ratios. HTTP error responses are rejected instead of being saved as tool
binaries. KAITO service ports are also validated before port forwarding begins.

## Behavior and compatibility

- **Visual Studio Code 1.146.0 or later is required.** Earlier VS Code versions cannot
  install this release.
- **Run Kubectl Commands is no longer a shell.** Quotes still group arguments, but
  pipelines, redirection, command chaining, command substitution, environment-variable
  expansion, globs, and `~` expansion are not supported. Use absolute paths where needed.
- **Saved kubectl commands are user-scoped.** Values placed in workspace settings are
  ignored so a cloned repository cannot introduce commands. Existing commands in user
  settings continue to work.
- **Custom kubectl executable settings are validated more strictly.** Workspace-level
  overrides, relative paths with separators, unsupported substitutions, and Windows
  batch wrappers are rejected.
- **Container Assist fails closed for unsupported credentials.** Legacy Microsoft Entra
  profiles, explicit tenant mismatches, path-backed credentials, kubeconfig exec or auth
  plugins, insecure TLS, embedded URL credentials, and kubeconfig `proxy-url` values are
  not used for direct namespace discovery.

## Under the hood

- Routine dependency and GitHub Actions updates across the extension, webview, and CI.
- Registry-neutral npm lockfiles support reproducible restores through the public npm
  registry and Microsoft's package-feed proxy.
- Container Assist remains pinned to the proxy-available `1.5.0` release with scoped
  security overrides.

## Thanks

Thanks to @bosesuneha, @Tatsinnit, @tejhan, and @davidgamero for contributions,
testing, and reviews.

## Where to go next

- [What the extension can do](../features/features.md)
- [Every command, setting and pinned tool version](../reference.md)
