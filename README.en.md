[![Documentation Status](https://readthedocs.org/projects/vscode-xp/badge/?version=latest)](https://vscode-xp.readthedocs.io/ru/latest/?badge=latest) [![Telegram chat](https://img.shields.io/static/v1?label=chat&message=Telegram&color=blue&logo=telegram)](https://t.me/s3curity_experts_community/75) [![en](https://img.shields.io/badge/lang-ru-green.svg)](https://github.com/Security-Experts-Community/vscode-xp/blob/develop/README.md)

# XP language support in Visual Studio Code

The [eXtraction and Processing (XP)](https://help.ptsecurity.com/en-US/projects/maxpatrol10/26.2/help/1566293515) language is used to create detection rules based on the analysis of events from endpoints, similar to [Sigma rules](https://github.com/SigmaHQ/sigma). In the XP language, you can develop rules for normalization, event aggregation, correlation and enrichment.

You can quickly start [here](./docs/GETTING_STARTED.en.md).

This extension was developed by [Dmitry Fedosov](https://github.com/DmitryOffsec) and [contributors](https://github.com/Security-Experts-Community/vscode-xp/graphs/contributors), it allows you to develop and test rules in VSCode and VSCodium, and publish them in the format required for your product.

Guide to working with the extension (partially outdated, updating process in progress): [https://vscode-xp.readthedocs.io/](https://vscode-xp.readthedocs.io/en/latest/)

## Main features

Expansion options:

- View and edit normalization, aggregation, correlation, enrichment and table list rules.
- Creation of correlation, enrichment and normalization rules from templates.
- View, edit, create integration and unit tests for correlation, enrichment and normalization rules.
- Run integration and unit tests for correlation, enrichment and normalization rules.
- Automatic addition of keywords, functions, typical XP language constructs and taxonomy fields.
- Static validation of source code for common errors.
- Filling in rules metadata.
- Creating and editing localization rules.
- Collection of rule graphs, schemas and database table lists.
- [Normalize and correlate events](#event-processing) from pasted text, text files and EVTX logs.
- Unpacking and packaging of examination packages into KB format files.

**Note:** For some of these operations, the extension uses additional utilities that are available in [separate repository](https://github.com/vxcontrol/xp-kbt/releases).

### Using the VSCode XP Workspace Project

You can easily get a ready-made development environment for XP if you use the [VSCode XP Workspace](https://github.com/Security-Experts-Community/vscode-xp-workspace) project. Everything in it is collected in a single Docker container, and editing occurs through the web version of VSCode.
Details in the project repository.

### Local KBT versions

`xpConfig.kbtVersionsDirectory` points to a folder containing unpacked KBT versions. By default, the extension looks in `${xpGlobalStorage}/kbt`. Each version is in a subfolder such as `kbt.28.1`. In local mode, you can select a version from the status bar. The extension saves the selected KBT path and the paths to the language server and formatter it finds. To use a separately unpacked distribution, set `xpConfig.kbtBaseDirectory` to its folder.

The `${xpGlobalStorage}/` prefix points to the XP folder in your VS Code profile (`User/globalStorage/securityexpertscommunity.xp`). Use it for KBT, the external language server, the formatter and the local output folder. After you move the profile, XP resolves these paths at the new location. XP replaces the old `${globalStorage}/` prefix with `${xpGlobalStorage}/` when migrating settings.

To check the paths after selecting a KBT version or moving a profile, follow these steps.

1. In the Command Palette, run **VSCode-XP: Show Active XP Tool Paths**.
2. Select a row to copy its path. To open the corresponding setting, select the gear icon next to the row.

### macOS quick start

Minimum steps to get rule builds and tests working on macOS (via Docker):

1. Install and start **Docker Desktop**.
2. Open your knowledgebase folder in VS Code (its root is the directory that contains `packages`).
3. Install the eXtraction and Processing extension.
4. The extension offers to configure the container backend — click **Configure**. If you dismissed the prompt, run the **VSCode-XP: Configure macOS Container Backend** command from the Command Palette.
5. In the setup wizard, select the knowledge base folder and choose a running container or create one. You can download KBT, specify an existing installation inside the container, or [use an unpacked KBT distribution on your Mac](#using-local-kbt-with-docker).
6. After configuring KBT, run a build or test. Progress appears in the `eXtraction and Processing` output channel.

See the sections below for how it works and which settings are available.

### macOS Hybrid Mode

On macOS, the extension runs in a local VS Code window. In Docker mode, KBT tools and the XPLang language server run inside the container. If you have XPLang or a formatter for macOS, you can [run them on your Mac](#xp-language-server).

The backend can be any Docker container that has XP tools installed. The container must bind mount the same knowledgebase directory that is opened in local VS Code, for example:

- host: `/Users/alice/Work/knowledgebase`
- container: `/workspaces/knowledgebase`

The wizard checks Docker, saves the knowledge base paths on the Mac and inside the container, and configures KBT. If the selected container has no KBT, you can download the latest or a specific `vxcontrol/xp-kbt` release, or point `xpConfig.docker.kbtBaseDirectory` to an existing installation inside the container. When creating a new container, the wizard uses the `mcr.microsoft.com/dotnet/sdk:8.0` base image and mounts the knowledge base at `/workspaces/knowledgebase`.

If the automatic notification was dismissed or you want to rerun setup later, use the **VSCode-XP: Configure macOS Container Backend** command from the Command Palette.

**How the extension installs xp-kbt into the container.** If you allow the automatic download, the wizard fetches `xp-kbt` right inside the container: it pulls the relevant GitHub release (`curl -fL <github-release-asset> | tar/unzip`), and if `curl`, `tar`, or `unzip` are missing, installs them via `apt-get`/`apk`. Before you agree, it's worth knowing that this means:

- you trust the [`vxcontrol/xp-kbt`](https://github.com/vxcontrol/xp-kbt/releases) repository and the TLS connection to GitHub;
- the container needs network access and root privileges;
- the downloaded archive is not verified against a checksum yet.

In local mode, XP data is stored in `${xpGlobalStorage}/output` by default. In Docker mode, the default is `tmp/xp-output` under the knowledge base root on the host. This corresponds to `<knowledge base path>/tmp/xp-output` in the container. To use a custom output folder in Docker mode, mount it in the container and set its host path in `xpConfig.outputDirectoryPath` and its container path in `xpConfig.docker.outputDirectoryPath`. The output channel shows mapped paths on the host.

When you open a trusted parent folder such as `Work`, the extension looks for Docker settings in `Work/knowledgebase/.vscode/settings.json`. If the settings pass validation and select Docker mode, values for `xpConfig.docker.*`, `xpConfig.toolExecutionMode` and `xpConfig.outputDirectoryPath` in this file take precedence for the selected knowledge base. Other settings come from VS Code. If set, `xpConfig.docker.workspaceHostPath` must point to the selected knowledge base.

When the extension uses Docker settings from the knowledge base, the setup wizard saves changes to the same file. If the knowledge base has no Docker settings of its own, the extension uses the open workspace’s settings.

Docker mode settings

- `xpConfig.toolExecutionMode`: `auto`, `local`, or `docker`
- `xpConfig.docker.containerName`
- `xpConfig.docker.workspaceHostPath`
- `xpConfig.docker.workspaceContainerPath`
- `xpConfig.docker.kbtBaseDirectory` — path to an existing KBT installation inside the container.
- `xpConfig.docker.localKbtDirectory` — path to unpacked KBT on the Mac.
- `xpConfig.outputDirectoryPath`
- `xpConfig.docker.outputDirectoryPath`
- `xpConfig.macos.showContainerSetupPrompt`

While the container is being created and KBT is being installed, the extension writes detailed progress to the `eXtraction and Processing` output channel. The setup notification includes a direct action to open that output.

#### Using local KBT with Docker

To use KBT unpacked on your Mac, select **Choose a Linux KBT folder** in the Docker setup wizard. You can also set `xpConfig.docker.localKbtDirectory` to the directory containing the Linux amd64 distribution. Use an absolute path (for example, `/Users/alice/Tools/kbt-linux-amd64`) or a path starting with `${xpGlobalStorage}/` (for example, `${xpGlobalStorage}/kbt/kbt.28.1`).

The extension builds a local Docker image with KBT and starts a container for the XP tools from that image. The image contains KBT at `/home/coder/xp-kbt`. If you select an existing container in the wizard, the extension keeps it and starts a separate XP container based on .NET SDK 8.0. The new container mounts the configured knowledge base and output directories. When the local path is set, the wizard uses that distribution without contacting GitHub.

To verify local KBT setup after creating a container, follow these steps.

1. Unpack a Linux amd64 KBT distribution on your Mac.
2. Run the Docker setup wizard for XP tools.
3. Choose to create a container.
4. At the KBT selection step, select **Set the Path Later**. The wizard saves the Docker configuration.
5. Set `xpConfig.docker.localKbtDirectory` to the unpacked distribution directory.
6. Reload the VS Code window.
7. Run a rule build or test. The `eXtraction and Processing` output channel shows image preparation and the operation running in Docker.

#### Docker setup troubleshooting

- Docker not installed: install and start Docker Desktop.
- Container not running: start a container with XP tools, choose an already running container in the wizard, or rerun the setup wizard and choose to create a new container.
- Path mapping failed: check that `workspaceHostPath` points to the local knowledgebase and `workspaceContainerPath` matches the bind mount in the container.
- If a tool is missing from the container, check the local distribution path in `xpConfig.docker.localKbtDirectory` or the existing installation path in `xpConfig.docker.kbtBaseDirectory`. You can also download KBT through the setup wizard.

### XP language server

The `xpConfig.lspMode` setting determines which language server the extension starts.

| Mode | How the extension selects a server |
| --- | --- |
| `auto` | The extension uses the configured XPLang path on the host. If the path is empty, it looks for XPLang in KBT in the selected environment and uses the built-in server if KBT has no XPLang executable. An invalid path or a startup failure does not trigger a switch |
| `kbt` | XPLang only. If it is unavailable, the server cannot provide completions or diagnostics |
| `legacy` | Built-in server only |

In Docker mode, leave `xpConfig.lspServerExecutablePath` empty to run `xp-sdk/cli/evt-xp-language-server` from `xpConfig.docker.kbtBaseDirectory` inside the container. This works with the Linux distribution of KBT.

To run XPLang on your Mac, set `xpConfig.lspServerExecutablePath` to the macOS executable, for example `/Users/alice/Tools/evt-xp-language-server`. Other KBT tools continue to run in Docker. You can set `xpConfig.formatterExecutablePath` separately to use a local formatter. Docker mode uses the container formatter by default.

Reload the VS Code window after changing the mode or server path. Builds and tests can run without a language server.

#### Taxonomy and translated suggestions

XPLang in Docker reads the taxonomy and translations directly from KBT. The extension sends container paths to the server and keeps host paths in VS Code settings.

For XPLang on the host, the extension updates `xplang_ls.taxonomy_path` (the `taxonomy.json` file) and `xplang_ls.taxonomy_i18n_path` (the `i18n` translations folder). Local mode uses the selected KBT distribution. In Docker mode, the extension copies these files from the container to `lsp/taxonomy` on the host.

When you open just `formula.xp`, the extension updates user settings. With a folder or workspace open, it also updates workspace settings. To check the result, trigger completion for the `action` field. If KBT provides a translation, the suggestion includes a description in your interface language.

#### Table list schema

`xplang_ls.schema_path` points to the table list schema on the host. The extension keeps a custom path if the file exists. The default is `lsp/schema.json` in the data folder for the current knowledge base. For XPLang in Docker, choose a file in the mounted knowledge base or output folder. The extension sends the corresponding container path to the server.

If the `lsp` folder has no schema yet, XP looks in the previous output folder inside the knowledge base. XP imports a schema from a shared output folder only if the workspace settings already point to that schema. If no schema is available, XP creates a file containing an empty object `{}`. To populate it, run **VSCode-XP: Compile All Rules and Lists** from the Command Palette. A successful build updates the schema. A failed build or a cache cleanup leaves the last working schema intact.

### Data storage and cache cleanup

XP creates an `xp-<id>` folder for each knowledge base under `xpConfig.outputDirectoryPath`. The ID depends on the knowledge base path, so copies in different folders use separate files.

| Folder | Contents and retention |
| --- | --- |
| `lsp` | The table list schema and the taxonomy copied from Docker persist across restarts |
| `cache` | Graphs and table lists persist across restarts. With `xpConfig.integrationTests.buildCache` enabled, XP checks source files, the KBT version and cached files before reusing them |
| `runs` | Working files, SIEMJ configurations and test reports. On startup, XP removes temporary files from ended sessions |
| `results` | Normalization, correlation and localization outputs. On startup, XP removes results older than seven days from ended sessions |

To free up space for the current knowledge base, follow these steps.

1. Copy any results you need for longer than seven days outside the XP data folder.
2. In the Command Palette, run **VSCode-XP: Clear XP cache and temporary files**.
3. Select the cache, temporary files or results. Confirm if you chose results. Manual cleanup removes results from ended sessions regardless of age.

After you clear the cache, XP rebuilds the required graphs the next time you run tests. Files in the previous output layout remain on disk.

## Event processing

Use one window to check which events your [normalization formulas](https://github.com/Security-Experts-Community/open-xp-rules) recognize and which correlation rules match them. Open a knowledge base and configure KBT before processing events.

1. In the Command Palette, run **VSCode-XP: Event Processing**. You can also use the **Object Tree** toolbar.
2. Choose an event source.
   - On the **Text** tab, paste one event per line.
   - On the **Files** tab, select **Choose Files…** and choose text files with one event per line or EVTX logs.
3. If any text events lack envelopes, select a MIME type such as `text/plain` under **Wrap Events**. XP preserves existing envelopes and converts EVTX logs automatically.
4. Select **Normalize** or **Correlate**. If prompted during normalization, choose the content root with the formulas you want to test.

After normalization, XP shows counts for normalized and unmatched events. You can open each group separately. After correlation, XP groups results by content root. If any rules matched, select **Open Correlated Events** to open the result file in a separate tab.

## Tests, results and content checks

- Open **Search content** in the **Object Tree**. Search matches names and paths, and the **Types** filter narrows the results. **Relations** shows where correlation rules reference the selected item. Potential matches are marked separately.
- Test editors let you edit table assertions. After an integration test, **Execution path** shows the stage details available in the saved result.
- **XP: Test results** shows the most recent result for each saved test run in the current window. You can open a test file, rerun failed tests or preview proposed changes to expectations. Rerun the tests after applying changes.
- In **Content checks**, choose the entire repository, uncommitted changes, a branch comparison, or specific files and folders. Then run the checks available for that scope.
- `xpConfig.showSourceFileButtons` shows buttons that open source files from the metadata, localization, table and test editors. The buttons are hidden by default. Changing the setting keeps unsaved edits.
- For local SIEM normalization graphs in a trusted workspace, `xpConfig.graphAppendixSource` uses `appendix.xp` from KBT (`kbt`, the default) or requires `contracts/xp_appendix/appendix.xp` in the knowledge base (`workspace`). In `auto` mode, the extension uses the knowledge base file when present and falls back to KBT otherwise. `xpConfig.normalizationUnitAppendix` controls the use of the KBT appendix in normalization unit tests separately.

To pack one SIEM package in a knowledge base with a single content root, set `package` on the task in `.vscode/tasks.json` alongside `"type": "XP"` and `"mode": "SIEM"`. Use the name of an existing package folder under `packages`, for example `"package": "demo"` for `packages/demo`.

## Local MCP server

The MCP server is disabled by default. It requires Node.js 20 or later in the VS Code Extension Host. Update VS Code if the endpoint command reports an older host runtime. Enable `xpConfig.mcp.enabled` in a trusted VS Code window containing the intended knowledge base. The server listens only on `127.0.0.1`. Set `xpConfig.mcp.port` to `0` to choose a free port automatically.

In the Command Palette, run **XP: Show MCP Server Endpoint**. The notification shows the endpoint. Use its copy button to copy the endpoint and token to the clipboard. Pass the token in the `Authorization: Bearer <token>` header. For a persistent token of at least 16 characters, set `xpConfig.mcp.token` in your VS Code user settings.

By default, agents receive a short guide when they connect. No separate skill installation is required. If the client supports MCP resources, agents can request workflows (`xp://docs/SKILL.md`), the tool reference (`xp://docs/TOOLS.md`), an architecture overview (`xp://docs/ARCHITECTURE.md`) and troubleshooting tips (`xp://docs/TROUBLESHOOTING.md`).

To disable the guide and documentation, set `"xpConfig.mcp.instructionsEnabled": false` and reconnect the client. The server address and token stay the same. All tools and the `xp://status` and `xp://jobs` resources remain available.

Start with `xp_workspace_status` to identify the knowledge base and check capabilities and tool readiness. `xp_tests_run` runs saved tests and returns a job ID. Use `xp_jobs_status` and `xp_jobs_results` to read progress and results.

Preview changes and confirm the selected edits before applying them. The extension rechecks the knowledge base and the inputs on which the plan depends. The bundled reference describes all 52 tools. [MCP tools](agent-skills/xp-mcp-server/TOOLS.md)

## For developers

The extension is being developed by the [Security Experts Community](https://github.com/Security-Experts-Community). You can take part in the project and contribute your expertise to it. The current list of project issues is published [in the issue list](https://github.com/Security-Experts-Community/vscode-xp/issues). The list of tasks can be found in a convenient form [in the repository project](https://github.com/orgs/Security-Experts-Community/projects/2/views/3).

### Compilation

To compile the extension:

1. Install [VSCode](https://code.visualstudio.com/).

2. Install [Node.js](https://nodejs.org/).

3. Create a local copy of the repository:

```
git clone https://github.com/Security-Experts-Community/vscode-xp
```

4. In the project root, run the `npm install` command.

### Repositories

Main on GitHub: [https://github.com/Security-Experts-Community/vscode-xp](https://github.com/Security-Experts-Community/vscode-xp)

Mirror on Codeberg: [https://codeberg.org/Security-Experts-Community/vscode-xp](https://codeberg.org/Security-Experts-Community/vscode-xp)

Mirror on GitFlic: [https://gitflic.ru/project/security-experts-community/vscode-xp](https://gitflic.ru/project/security-experts-community/vscode-xp)

### Compiling all parts of the project

To carry out development, you need to assemble a client, server, ui toolkit for old views and new views with embedded react, use the command `npm run compile`.

For the webview development use the command `npm run watch:webview` and launch the `Launch Client (Webview DEV)` configuration.

### Assembling the extension into an installation package

Before building the extension installation package (\*.vsix file), you need to run the command `npm install -g vsce` in the root of the project.

To build the extension installation package, run the command `vsce package -o vscode-xp.vsix` or run the `publish.py` script in the project root.

### If code changes are not updated during development

This is very rare, but it happens. We write `npm run package` and `npm run compile` one by one
