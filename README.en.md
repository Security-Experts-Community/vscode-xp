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
- Checking the response of the entire correlation graph to unprocessed events.
- Unpacking and packaging of examination packages into KB format files.

**Note:** For some of these operations, the extension uses additional utilities that are available in [separate repository](https://github.com/vxcontrol/xp-kbt/releases).

### Using the VSCode XP Workspace Project

You can easily get a ready-made development environment for XP if you use the [VSCode XP Workspace](https://github.com/Security-Experts-Community/vscode-xp-workspace) project. Everything in it is collected in a single Docker container, and editing occurs through the web version of VSCode.
Details in the project repository.

### Local KBT versions

`xpConfig.kbtVersionsDirectory` points to a folder containing unpacked KBT versions. By default, the extension looks in `${xpGlobalStorage}/kbt`. Each version is in a subfolder such as `kbt.28.1`. In local mode, you can select a version from the status bar. The extension saves the selected KBT path and the paths to the language server and formatter it finds. To use a separately unpacked distribution, set `xpConfig.kbtBaseDirectory` to its folder.

The `${xpGlobalStorage}/` prefix resolves paths relative to the XP extension folder in VS Code user data (`User/globalStorage/securityexpertscommunity.xp`). It is supported in the settings for KBT paths, the external language server, the formatter, and the local output folder. The extension can read the previous `${globalStorage}/` prefix and saves paths inside its storage with the new prefix when it migrates settings. Run **VSCode-XP: Show Active XP Tool Paths** to see the resolved paths.

### macOS quick start

Minimum steps to get rule builds and tests working on macOS (via Docker):

1. Install and start **Docker Desktop**.
2. Open your knowledgebase folder in VS Code (its root is the directory that contains `packages`).
3. Install the eXtraction and Processing extension.
4. The extension offers to configure the container backend — click **Configure**. If you dismissed the prompt, run the **VSCode-XP: Configure macOS Container Backend** command from the Command Palette.
5. Go through the wizard: select the knowledgebase folder, let it check Docker, then pick an already running container with XP tools or create a new one. If `xp-kbt` is not found in the container, choose **Download the latest xp-kbt**, **Choose the xp-kbt version**, or **Enter the path manually**.
6. Done: build and test operations run through the container. Detailed progress is shown in the `eXtraction and Processing` output channel.

See the sections below for how it works and which settings are available.

### macOS Hybrid Mode

On macOS, the extension runs locally in normal VS Code: UI, tree views, editors, language features, webviews, commands and knowledgebase file access stay on the host filesystem. Only operations that require `xp-kbt`, `siemj`, `normalizer-cli` or build tools are executed inside a Docker container.

The backend can be any Docker container that has XP tools installed. The container must bind mount the same knowledgebase directory that is opened in local VS Code, for example:

- host: `/Users/alice/Work/knowledgebase`
- container: `/workspaces/knowledgebase`

When the extension starts in local macOS VS Code, it offers to configure the container backend. The wizard selects the local knowledgebase path, checks Docker, selects a running container or creates a new tools container, detects the container mount path, detects or asks for the KBT path, and saves settings. If xp-kbt is not found in the selected container, the wizard can download the latest `vxcontrol/xp-kbt` release, let you choose one of the recent releases, or use a manually entered KBT path. A new container is created from `mcr.microsoft.com/dotnet/sdk:8.0`, bind mounts the selected knowledgebase at `/workspaces/knowledgebase`, and then continues through the same KBT installation step.

If the automatic notification was dismissed or you want to rerun setup later, use the **VSCode-XP: Configure macOS Container Backend** command from the Command Palette.

**How the extension installs xp-kbt into the container.** If you allow the automatic download, the wizard fetches `xp-kbt` right inside the container: it pulls the relevant GitHub release (`curl -fL <github-release-asset> | tar/unzip`), and if `curl`, `tar`, or `unzip` are missing, installs them via `apt-get`/`apk`. Before you agree, it's worth knowing that this means:

- you trust the [`vxcontrol/xp-kbt`](https://github.com/vxcontrol/xp-kbt/releases) repository and the TLS connection to GitHub;
- the container needs network access and root privileges;
- the downloaded archive is not verified against a checksum yet.

If that doesn't fit your security requirements, install `xp-kbt` into the container yourself beforehand and just point `xpConfig.docker.kbtBaseDirectory` at it. The automatic download is then skipped.

In local mode, temporary results are stored in `${xpGlobalStorage}/output` by default. In Docker mode, the default is `tmp/xp-output` under the knowledge base root on the host. This corresponds to `<knowledge base path>/tmp/xp-output` in the container. To use a custom output folder in Docker mode, mount it in the container and set its host path in `xpConfig.outputDirectoryPath` and its container path in `xpConfig.docker.outputDirectoryPath`. The output channel shows mapped paths on the host.

Docker mode settings

- `xpConfig.toolExecutionMode`: `auto`, `local`, or `docker`
- `xpConfig.docker.containerName`
- `xpConfig.docker.workspaceHostPath`
- `xpConfig.docker.workspaceContainerPath`
- `xpConfig.docker.kbtBaseDirectory`
- `xpConfig.outputDirectoryPath`
- `xpConfig.docker.outputDirectoryPath`
- `xpConfig.macos.showContainerSetupPrompt`

While the container is being created and KBT is being installed, the extension writes detailed progress to the `eXtraction and Processing` output channel. The setup notification includes a direct action to open that output.

#### Docker setup troubleshooting

- Docker not installed: install and start Docker Desktop.
- Container not running: start a container with XP tools, choose an already running container in the wizard, or rerun the setup wizard and choose to create a new container.
- Path mapping failed: check that `workspaceHostPath` points to the local knowledgebase and `workspaceContainerPath` matches the bind mount in the container.
- Tool not found in container: run the setup wizard again and choose `Download the latest xp-kbt`, `Choose the xp-kbt version`, or check `xpConfig.docker.kbtBaseDirectory`.

### XP language server

`xpConfig.lspMode` controls which language server runs.

- `auto` uses the external server specified in `xpConfig.lspServerExecutablePath` or discovered in the local KBT distribution. In Docker mode and in local VS Code on macOS, the external server requires an explicit path to an executable on the host. If no external server is configured or discovered, the extension uses the built-in server. If the selected external server is unavailable or fails to start, language features are unavailable.
- `legacy` uses the built-in server.
- `kbt` requires the external server. If it is unavailable or fails to start, language features are unavailable.

On macOS, you can set `xpConfig.formatterExecutablePath` to a formatter on the host. If this path is empty, the extension uses the container formatter in Docker mode.

When the mode changes, the extension prompts you to reload the VS Code window. Builds and tests use the configured XP tools and can run without a language server.

The external server receives the path to `taxonomy.json` in `xplang_ls.taxonomy_path` and the path to the adjacent `i18n` folder in `xplang_ls.taxonomy_i18n_path`. The `i18n` folder contains translations used in taxonomy field hints. In Docker mode, the extension copies the taxonomy folder from the container to `lsp-inputs/taxonomy` inside the host output folder and passes the copied paths to the external server running on the host. `xplang_ls.schema_path` contains the host path to the table list schema. This is typically `packages/schema.json` relative to the output folder. A build that generates the schema populates the file.

## Event normalization

To write correlation rules, in general, you will need event normalization formulas. In our [open expertise repository](https://github.com/Security-Experts-Community/open-xp-rules) you can find basic normalization formulas. In the future there will be other types of rules in the XP language created by the community.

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
