# Package Scripts

This gives an overview of the `npm` scripts available for development and release of the extension. See the `scripts` block in [package.json](../../../../package.json).

These can all be run from the command line in the root of the repository (with `npm` installed), using `npm run {script-name}`.

## Prerequisites

- **Node.js 22.** This is the version CI builds and packages with. There is no
  `engines.node` constraint or `.nvmrc`, so nothing enforces it locally.
- VS Code `^1.146.0`, per `engines.vscode`.

## Environment Initialization

- `install:all`: Installs `npm` dependencies for both the main extension project and the `webview-ui` sub-project. It's recommended to use this instead of `npm install`, which will only install dependencies for the main project. Note that both installs pass `--legacy-peer-deps`; a bare `npm install` will fail on peer dependency resolution.
- `prepare`: installs the husky git hooks. Runs automatically after `npm install`.

## Development and Testing

- [`dev:webview`](./webview-development.md#developing-the-ui): for concurrent development/debugging of webview UX.
- `build:webview`: bundles and minifies the webview UX for consumption by the extension.
- `webpack`: builds the webview UX and then bundles the extension in production mode. This does not produce a `vsix`; use `package` for that.
- `package`: packages the extension into a `vsix` (`vsce package --no-dependencies`).
- `test`: runs automated tests.
- `test:scripts`: runs the unit tests for the `scripts/` tooling. Plain node and mocha, so no compile step.
- `test:fuzz`: runs the fuzzing test suite.

### Running external tools safely

Treat values from kubeconfig files, cluster resources, workspaces, webviews, and
service responses as untrusted when invoking a local executable. Pass the binary
and an argument array to `execFile` from `src/commands/utils/shell.ts`; do not
interpolate those values into a command string passed to `exec`. Quoting a value
inside a shell command is not a substitute because quoting rules differ between
platforms and values can contain quote-breaking shell metacharacters.

Add a regression test containing representative Unix and Windows metacharacters
whenever an external-tool invocation accepts values outside the extension's
control. The test should verify both argument boundaries and that the execution
path uses `execFile`.

### Validating cluster object names

Names served by a cluster's API server are untrusted for the same reason. kubectl does
no client-side validation on read, so a hostile or compromised endpoint can return any
bytes for `metadata.name`.

Use `validateK8sNames` / `validateK8sName` from `src/commands/utils/kubernetesNames.ts`
on node, namespace, pod, container and custom-resource names as soon as they are read
back from the cluster, and again on any that return over the webview channel. A
conforming API server only ever assigns DNS-1123 names, so rejecting anything else costs
nothing for real clusters.

Invoke kubectl with `invokeKubectlCommandArgs(kubectl, kubeConfigFile, args)` from
`src/commands/utils/kubectl.ts`. Buffered commands use an AKS-owned one-shot runner,
not the Kubernetes extension's private child-process list. It launches kubectl with
an argument array and no shell, adds `--kubeconfig` at the end or before a `--`
separator, and releases completed commands. Deactivating AKS cancels active commands.

The runner reads user-configured executable paths, including OS-specific and legacy
overrides. Executable path substitutions read only user/default configuration values,
the host environment, `${userHome}`, and `${pathSeparator}`. Workspace/editor variables,
command substitutions, and relative executable paths are rejected. Bare executable
names are resolved only through absolute PATH entries.
Workspace-level executable settings are ignored. It preserves Windows executable
suffixes, plugin PATH entries, Windows HOME, WSL routing and automatic client-version
selection. Automatic selection probes the target kubeconfig, validates the returned
version, and reuses the existing binary downloader. If inference or downloading fails,
it keeps the already selected client, matching the previous fallback. WSL uses a fixed shell probe to
read the default shell's PATH; no kubectl arguments enter that probe. WSL lookup and
execution exclude empty and relative PATH entries, require absolute executable paths,
and launch helper utilities by absolute path.

With the Snap compatibility flag enabled on Linux or WSL, stdout passes through a
separate `/bin/cat` process rather than a shell pipeline. The native copier is disabled
on Windows and macOS. The result retains kubectl's exit code and
separate stderr. Signal termination of either child, spawn, output-limit and copier
failures remain errors even under `NonZeroExitCodeBehaviour.Succeed`; ordinary
nonzero kubectl exits retain complete
`{ code, stdout, stderr }` results in that mode.

Execution flow:

```text
AKS arguments + optional stdin
  -> resolve kubectl and execution settings
  -> kubectl process -> optional Snap stdout copier
  -> exit code, stdout and stderr
```

Pass optional input and diagnostic masks as a fifth argument:

```typescript
invokeKubectlCommandArgs(kubectl, kubeConfigFile, ["create", "-f", "-"], undefined, {
    stdin: secretJson,
    sensitiveStdin: true,
});
```

Mark local-file argument positions with `localFileArgs`, for example `{ localFileArgs: [2] }`
for `["apply", "-f", manifestPath]`. WSL translates these paths and the kubeconfig with
`wslpath`; native execution leaves them unchanged. Pod command arguments and remote
URLs are not local files and must not be marked. Commands typed in the Run Kubectl
Command panel use guest paths when WSL is enabled.

Keep credentials out of argv and temporary files. Mark sensitive argument positions
with `sensitiveArgs`, for example the KAITO JSON body. Command descriptions also
redact joined and split `--from-literal` values and curl data arguments. Sensitive
command failures omit raw diagnostic details, which may echo the input. Successful
results and `Succeed` results are not redacted, so callers must not log sensitive
output. The KAITO test panel prohibits console logging.

The kubernetes-tools string API,
`kubectl.api.invokeCommand`, runs in a shell and an eslint rule rejects it. The only
exceptions are constant commands on the default kubeconfig, each marked with an
`eslint-disable` comment. The Run Kubectl Command panel splits what the user typed with
`parseKubectlCommandArgs`, preserving quoted UNC paths. Pipes and redirection are not
supported there. Existing long-running streams keep their observation integration;
the one-shot runner does not change it.

Some paths still reach a shell: commands sent to a terminal with `terminal.sendText`, and
vscode-kubernetes-tools tree nodes, which build kubectl strings from the resource names
they are given. Validate any cluster-supplied value before it reaches one of these, for
example a port with `parseServicePort` or a name with `isValidK8sName`. An eslint rule flags
`sendText`, so each use needs an `eslint-disable` comment saying why its values are safe.

kubectl output is capped at 20 MiB per stream, matching the old maxBuffer limit.
Larger output stops kubectl and its optional stdout copier and returns an error.
Before release, run native Windows, live WSL and Snap-confinement smoke tests in
addition to the cross-platform argument and settings tests.

## Checks that gate a pull request

Run these before pushing. Each has a corresponding CI job.

- `lint:all`: lints both the extension and `webview-ui`. The **Build** workflow runs a lint step.
- `lint-fix:all`: the same, applying autofixes.
- `test`: the **Build** workflow runs this on Linux, macOS and Windows. On Linux it needs a display, so CI wraps it as `xvfb-run -a npm run test`.
- `test:fuzz`: the **Fuzzing Tests** workflow runs this on every pull request, and nightly.
- `docs:check`, `docs:reference:check`: the **Docs Check** workflow runs both when a pull request touches `docs/`, `scripts/`, `package.json`, `package.nls.json` or `resources/`. See [Documentation](#documentation).
- `prettier-format`: formats the repository with Prettier.

**Prettier Check** is the one exception to "each has a CI job that will fail the PR". It only triggers when a pull request touches a `.ts` or `.tsx` file, but the job itself checks `.json`, `.css` and `.md` as well. A documentation-only pull request is therefore never format-checked, so run `prettier-format` regardless of what you changed.

Pull requests are also limited to **1200 changed lines** by the **PR Size Checker** workflow. Include `[skip pr-size]` in the most recent commit message only when a larger change is genuinely unavoidable — the workflow reads that commit, not the whole branch.

## Documentation

These validate this book against what `package.json` actually contributes, so command IDs, setting names and menu paths in prose cannot drift from the extension. The **Docs Check** workflow runs `docs:check` and `docs:reference:check` on any pull request that touches either side.

- `docs:check`: runs all documentation checks. Pass names to run a subset, for example `npm run docs:check menu-paths`.
    - `identifiers`: flags an `aks.*` or `azure.*` identifier in prose that `package.json` does not contribute. Fenced code blocks are skipped, so a sample quoting another extension's settings is not an error.
    - `titles`: flags a bold command label beginning `AKS:` that names no contributed command. See below.
    - `menu-paths`: flags a menu breadcrumb that does not match the real menu.
    - `menu-syntax`: flags menu navigation written as prose instead of `**A** > **B**`. See below.
    - `coverage`: warns about a command documented nowhere in prose.
    - `orphans`: warns about an image no page references.
- `docs:reference`: regenerates the reference pages under `src/reference/`. These carry a `DO NOT EDIT` header — change the generator or `package.json`, not the output.
- `docs:reference:check`: fails if those pages are stale. Run `docs:reference` and commit the result.

Links, images, anchors and `SUMMARY.md` completeness are deliberately **not** checked here. `lychee --offline --include-fragments` covers the first three and handles raw HTML and URL fragments properly, and `mdbook build` with `create-missing = false` fails on a `SUMMARY.md` entry with no page.

### Naming a command

Write a command name in bold, exactly as `package.json` contributes it:

```markdown
Run **AKS: Create Argo CD Application** from the Command Palette.
```

`titles` checks every bold label beginning `AKS:` against the contributed commands and submenus, so a page cannot go on using a name the extension dropped. Both the palette form (`AKS: Create a GitHub Workflow`) and the menu form (`Create a GitHub Workflow`) are accepted, because menus show the title without its category.

The check is deliberately limited to the `AKS:` prefix. Any bold string could be a command name, but most are ordinary emphasis, and guessing which is which produces false positives that train people to ignore the check. The prefix is only ever written when a command is meant.

This closes a gap the other checks left. `identifiers` validates IDs and `menu-paths` validates breadcrumbs, but a command named by title alone was checked by neither — which is how a page kept naming a command for months after it was renamed, with every check passing.

### Writing menu navigation

Write navigation with `>` between the steps, and bold each one:

```markdown
Right-click your AKS cluster > **Troubleshoot & Diagnose** > **Troubleshoot Network Health** > **Collect TCP Dumps**
```

Not as prose:

```markdown
Right-click your AKS cluster and select **Troubleshoot & Diagnose** and then
click on **Collect TCP Dumps**
```

`menu-paths` only recognises the first form, so an instruction written the second way is skipped rather than validated — the page can go stale and nothing reports it. `menu-syntax` exists to make that a visible error instead of silence.

The convention is not only for the tooling. `>` states where the menu ends, which prose cannot: "click **Create Cluster** and select **Create Standard Cluster**" reads as two menu levels, but the second is a button in the wizard the first opens. Writing the menu part with `>` and leaving the rest as prose keeps that boundary clear for readers too.

If a line mentions right-click without giving an instruction — naming the context menu, say — put this marker on the page:

```markdown
<!-- docs-check: not-a-menu -->
```

### Documenting the classic menu

The menu layout depends on the `aks.simplifiedMenuStructure` setting, which defaults to `true`. `menu-paths` validates breadcrumbs against that default.

A page that deliberately documents the classic layout (the setting turned off) opts out by including this marker anywhere in the file, usually in an HTML comment:

```markdown
<!-- docs-check: classic-menu -->
```

Breadcrumbs on that page are then accepted if they match either menu. Use it only for pages genuinely about the classic layout — a breadcrumb that is simply out of date should be fixed, not marked.

## Not for Running Directly

Some scripts are invoked by other scripts or tools, so need not be run directly, or are otherwise not required for general development tasks:

- `vscode:prepublish`: used by the `vsce` command for packaging the extension into a `vsix` file for distribution.
- `webpack-dev`: builds the `webview-ui` project and then bundles the extension code in development mode (`--watch`). This is the `preLaunchTask` for the `Extension` debug profile (F5).
- `test-compile`: compiles the extension typescript (after building the `webview-ui` project) without webpacking it, then runs `scripts/prepare-test-assets.js`, which copies `resources/yaml/aks-deploy.template.yaml` next to the compiled output and the `containerization-assist-mcp` skills into `dist/skills`. This is a prerequisite to running automated tests.
- `lint`: lints the extension only. `lint:all` is usually what you want.
- `eslint-inspector`: opens the ESLint config inspector for debugging lint rules.
- `watch`: not used by any current workflow, but can be useful for editing while debugging.

### **Local VSIX Sharing and How to Share via a GitHub Comment**

Follow these steps to modify the `package.json` version, generate a VSIX file, and prepare it for sharing as a renamed file in a GitHub comment:

### **Step 1: Update the `package.json` Version**
1. Open the **`package.json`** file in your project directory.
2. Find the `"version"` field.
3. Update it to a unique test version (e.g., `1.0.0-test.1` or include a timestamp for uniqueness).  
   Example:
   ```json
   {
     "name": "my-extension",
     "version": "1.0.0-test.1",
     "main": "extension.js"
   }
   ```
4. Save your changes.

### **Step 2: Generate the VSIX File**
1. Open a terminal in your project directory.
2. Run the following command to package the extension: ([How to install `vsce`](https://www.npmjs.com/package/@vscode/vsce))
   ```bash
   npm run package
   ```
3. A file like `my-extension-1.0.0-test.1.vsix` will be created in your project directory.

### **Step 3: Rename the File for Sharing**
1. **Rename the VSIX File:**
   GitHub does not allow direct upload of files with the `.vsix` extension. To work around this:
   - Rename the file by appending `.zip` to the original name.  
     Example:  
     Rename `filename.vsix` to `filename.vsix.zip`.

2. **Upload to GitHub:**
   - Drag and drop the renamed file (`filename.vsix.zip`) into your GitHub comment or PR description. 

### **Final Notes**
- This renaming approach avoids additional steps like zipping or compressing the file.
- The development team is typically familiar with this process, making it a quick and effective way to share test versions.

Happy coding! 🚀
