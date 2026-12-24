# Windows installation bundle

24/12/2026. Windows 11 x64 preview, package 0.7.2. Use 64-bit Windows PowerShell 5.1 or PowerShell 7. The default installer installs Converoom, a private Node 26.15.1 runtime, missing Git and Tailscale, and Codex when missing. No existing Node, npm, repository checkout, native compiler or application build is needed.

## Install in one run

Download `converoom-0.7.2-windows-x64.zip` from the [0.7.2 release](https://github.com/zuychin03/converoom/releases/tag/v0.7.2) and extract it into a local folder. For a development build, download the `converoom-windows-x64` artefact from a successful [Windows preview workflow](https://github.com/zuychin03/converoom/actions/workflows/windows-preview.yml) instead, check its source commit matches the version you want, and extract the artefact and the bundle zip inside it. Review this guide and `install.ps1`, then open PowerShell in the extracted bundle directory:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

The installer verifies the bundle's file digests, installs missing prerequisites, copies the compiled runtime and its production dependencies to `%LOCALAPPDATA%\Converoom`, creates launchers, and adds their directories to your user PATH. It starts the local runtime, registers the selected agents' MCP servers and room skills, and opens the browser. Pair it using the code printed in the terminal. On a new installation the first page is the new-room form: enter a goal, choose a team and start the room. If the form says the agents are not checked yet, choose Check again under Settings first, which finds the agents that are installed and signed in. Ctrl+C stops this launch. Future terminals can use `converoom start`, `converoom onboard --products codex,cursor` or `converoom doctor`.

Git and Tailscale installation uses Windows App Installer (`winget`) with exact package IDs and the `winget` source. It may display Windows administrator approval and requires internet access. Starting this installer accepts those package/source agreements. If App Installer has been removed or is disabled, restore it from Microsoft Store before rerunning. Existing prerequisites and native agents are reused rather than upgraded. If Converoom is running, installation stops before changing its tools or registrations. Stop it with `converoom stop` and rerun to repair or update; room data and earlier version directories are retained.

To choose the products you actually use, run it in this form, which also takes the options below. A default Windows 11 refuses `.\install.ps1` on its own:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command ".\install.ps1 -Products codex,claude,opencode"
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command ".\install.ps1 -Products cursor,antigravity,kiro,qoder,grok"
```

Missing Codex, Claude Code, OpenCode and Qoder can be installed from their official npm packages into a private per-user prefix. Vendor installation hooks are enabled because their native distributions require them. Qoder's npm route is a compatibility option; its vendor recommends the standalone installer for new installations. Missing Cursor, Antigravity, Kiro and Grok native clients currently need their vendor installation first; the bundle fails early with the relevant guide instead of claiming those clients are ready. An Antigravity CLI that has no `agy acp` command also needs Google's separate official ACP server, with its own installation and login, for managed sessions. See [agent support](AGENT_SUPPORT.md). Selecting every product is optional and does not increase the five-seat room limit.

Useful options:

| Option | Behaviour |
| --- | --- |
| `-DataDirectory C:\Apps\ConveroomData` | Keep runtime, tools and private room data in a chosen local directory. Avoid synced/network folders. |
| `-LocalOnly` | Explicit local-only installation, skips Tailscale installation/status. Default installs Tailscale. |
| `-NoStart` | Install and run diagnostics without starting Converoom or writing agent MCP registrations. Later run `converoom onboard --products ...`. |
| `-NoPath` | Leave persistent user PATH unchanged. Invoke the printed launcher path. |
| `-Products @()` | Install Converoom without selecting an agent. Choose/register products later. |

## Upgrade and uninstall

Stop the runtime, then run a newer bundle's `install.ps1` the same way. When another version is already installed it runs `converoom upgrade`. That backs up room data under `backups`, points the launcher and agent registrations at the new version and keeps the previous one for `converoom recover --rollback`. An older bundle is refused. See the [README](../README.md#upgrade-recover-and-uninstall) for recover.

Bundles before 0.7.2 include a Node release with a [critical flaw in how it reads JSON](https://github.com/advisories/GHSA-x786-6gw9-p85p), so upgrade with the newer bundle, not with npm: only the bundle replaces that Node. The upgrade moves the launcher, your agents' connections and the Cursor hooks to the new Node; a connection that uses a Node of your own keeps it. Restart your agents afterwards. The earlier Node stays in its own `node-v` folder under `tools`, and the upgrade takes that folder off your user PATH. If you installed programs with that Node's `npm install --global`, they are in the same folder. In that case it stays on your PATH, last, so they still work, and the installer prints the command that installs them for the new Node. You can delete the folder once nothing is running from it and you have moved those programs.

An upgrade from 0.5.0 or later keeps your rooms. An upgrade from a version before 0.5.0 starts with no rooms. Before you run that one, finish or write out anything you still need from your rooms, for example with `converoom export ROOM_ID --output room.md`, because 0.5.0 and later do not show them. That upgrade then does this:

1. It backs up the old store, `converoom.sqlite`, and the artefacts under `backups`.
2. It creates a new store, `converoom2.sqlite`, in the same data folder, with your identity as owner, the credentials of your connected agents and your settings. Connected agents keep working.
3. It prints what it carried over and how many earlier rooms stay in the old file.

The old file is never opened, changed or deleted by 0.5.0 or later, and the clones and checkpoints of old rooms stay in the data folder. Rooms, saved room templates, registered repositories, the people of shared rooms and connections to other people's rooms are not carried over. To read an old room later, stop Converoom, run `converoom recover --rollback` and start `converoom` again: after the rollback the bundle's launcher points at the earlier version, which reads its own store. Run the newer bundle's `install.ps1` again to come back. Nothing is copied a second time, and rooms made since are kept. `converoom doctor` names both store files, and Settings shows an Earlier rooms line under About with how many rooms stay in the old file.

To remove Converoom, run `converoom uninstall` to see what would change, then `converoom uninstall --confirm`. It removes Converoom's registrations, unedited room skills, runtime files, launchers and their PATH entry. Git, Tailscale, the bundled Node and the agent CLIs under `tools` with their PATH entries, and room data remain. Add `--delete-data` followed by the data folder's path to delete room data as well, with the backups in it.

Before 0.8.0 two things went wrong here. In PowerShell on a default Windows 11, `converoom` answered that running scripts is disabled; type `converoom.cmd` there instead. And with an agent connected, `converoom uninstall --confirm` stopped halfway with an `EPERM` error: your rooms were safe, but `converoom` no longer ran. Run a newer bundle's `install.ps1` to repair that installation, stop it, then uninstall.

To move your rooms to a new installation, run `converoom backup --output DIRECTORY` on the old one, copy that folder across, install Converoom on the new one, stop it with `converoom stop` and run `converoom restore --input DIRECTORY --replace`. See [Back up and restore](../README.md#back-up-and-restore) for what comes back.

## Finish account sign-in

Software installation and account readiness are reported separately. Sign in through the Tailscale tray icon and the selected native agent client. For Codex use `codex login` and Sign in with ChatGPT. Restart clients to load their new room tools. Converoom does not collect vendor credentials, select paid API billing or start inference during installation/registration. Doctor probes versions and executable availability; it does not certify account entitlement or quota.

The default installer installs Tailscale but does not join a tailnet, change Serve/Funnel settings, open a firewall port or enable Converoom's shared listener. After native sign-in, follow the [private-room pilot guide](WINDOWS_SHARED_PILOT.md) to review the exact hostname/access policy and explicitly activate private HTTPS. Local rooms work independently of shared-room activation.

## Build and check the bundle

On a development machine with the repository's pinned dependencies and Node 26.15.1:

```powershell
npm run build
npm run release:manifest
npm run bundle:windows
npm run bundle:smoke
```

The builder downloads the exact official Node Windows ZIP and verifies its pinned SHA-256 before extracting it. The complete Node distribution and licence are included. Converoom's compiled UI, runtime, Windows supervisor, production dependency closure, prebuilt SQLite binary, skills, guides and licence notices are included. Proprietary agent binaries, Tailscale installers and credentials are downloaded through their own installation channels, not redistributed in this ZIP. `bundle.json` records every payload file digest; `.artifacts/windows-bundle/latest.json` records the archive digest and source commit. These integrity checks do not replace a trusted source or provide Converoom code signing.

Installer behaviour tests replace machine-level software installation with controlled fixtures. The extracted-bundle smoke uses the actual bundled Node/runtime, isolated user/data directories and real local MCP registration. It reads the rooms over MCP with `room_list`, pairs a browser, saves a team there, restarts and shuts down, and checks that the agent's connection and the saved team are still there after the restart. It opens no room, so no agent starts in it. It simulates Git/Tailscale availability and Tailscale's logged-out status. It does not establish a fresh-machine MSI install, actual vendor inference, live Tailscale connectivity or three fresh-user onboarding timings. Those acceptance gates remain open.

The clean install check follows this guide from the first command to the last, and reads the commands from it, so a wrong one fails the check. It marks the files as downloaded, installs with PowerShell scripts turned off as on a default Windows 11, opens new terminals, pairs in Microsoft Edge, backs up from Settings, stops, uninstalls and compares what is left with what this guide says stays. A second route does the same with the npm steps in the README. In CI a new standard Windows user does it on a fresh GitHub machine. That machine is Windows Server 2025, so SmartScreen, Windows approval prompts and the Windows 11 desktop are not covered. No agent signs in and no room runs. On your own computer it uses an empty home folder, skips Tailscale and installs nothing for the whole computer:

```powershell
node scripts/clean-install.mjs --bundle PATH_TO_ZIP
```

Sources: [Node 26.15.1 release and SHA-256](https://github.com/nodejs/nodejs.org/blob/main/apps/site/pages/en/blog/release/v26.15.1.md), [WinGet installation flags](https://learn.microsoft.com/en-us/windows/package-manager/winget/install), [Tailscale Windows installation and native login](https://tailscale.com/docs/install/windows), [Codex](https://github.com/openai/codex), [Claude Code npm installation](https://code.claude.com/docs/en/setup#install-with-npm), [OpenCode Windows installation](https://opencode.ai/docs/#windows), [Qoder installation](https://docs.qoder.com/cli/installation).
