# The hub on Windows

How to run the engine `praetoriumd` natively on a Windows machine that holds the vault (the **hub**), so that it:
- starts by itself at boot, with nobody signed in;
- serves loopback and the machine's Tailscale address;
- is the only way your agents reach the vault, because Windows itself shuts their account out of the vault folder.

Agents on other machines, and in WSL distros on the hub itself, reach the engine over the tailnet with a URL and a
token (`PRAETORIUM_URL`, `PRAETORIUM_TOKEN`). None of them holds a copy of the vault.

The commands below run in PowerShell, as **you** (the vault's owner) unless a step says otherwise. Where a step says
"elevated", use an administrator PowerShell. `<vault>` is the vault folder, `<agents>` the Windows account your agents
run as, and `<tailnet address>` the hub's address from `tailscale ip -4`.

## 1. What the hub needs
- **Python 3.11 or newer and Praetorium**, for your account: `uv tool install git+<this repository's URL>`. This
  puts `praetoriumd` and `prae` on your PATH.
- **Git for Windows 2.38 or newer** (`git --version`), for git sync. An older git still syncs, but a conflicting pull
  briefly shows conflict markers in a note ([git sync](sync.md), Conflicts).
- **Tailscale on Windows**, signed in, with **Run unattended** on (Tailscale's tray menu, Preferences). Without it
  Tailscale connects only once someone signs in to Windows, so after a reboot the engine never gets its tailnet
  address. Check: `tailscale debug prefs` shows `"ForceDaemon": true`. In the Tailscale admin console, also turn on
  "Disable key expiry" for the hub, or it drops off the tailnet after 180 days.
- **The vault on the hub's own disk**, inside your user profile (for example under `Documents`). A profile is
  normally open only to your account, SYSTEM and administrators, but software can add other entries: check with
  `icacls "<vault>"` and look for any account or group you don't expect. Step 4 adds an explicit deny for the
  agents' account, which wins over any of them.
- For `--git-sync`: the vault is a clone with an upstream, and git can push from your account without a prompt (Git
  Credential Manager or an SSH key). Check with `praetoriumd sync status --vault <vault>`.

## 2. A token for the agents
```powershell
praetoriumd token new --label "agents"
```
It prints the token once: give it to the agents as `PRAETORIUM_TOKEN`. The token file is
`%APPDATA%\praetorium\tokens`, holding only digests. If `praetoriumd` creates that folder, it gets an ACL for your
account and SYSTEM only. A folder that was there already keeps its ACL: `token new` (and `serve`) then warn if any
other account may write it, since that account could add a token of its own, and print the `icacls` command that
restricts it. Check with `icacls "$env:APPDATA\praetorium"`.

## 3. Let the tailnet in (elevated)
Windows Firewall blocks the engine's port by default. Allow it only from the tailnet, and from WSL distros on the hub
if agents run there:
```powershell
New-NetFirewallRule -DisplayName "Praetorium engine" -Direction Inbound -Protocol TCP -LocalPort 7341 `
  -RemoteAddress 100.64.0.0/10, fd7a:115c:a1e0::/48, 172.16.0.0/12 -Action Allow
```
The rule names the port, not a program. The engine's process is the Python behind `praetoriumd`'s launcher, not the
launcher itself. Drop `172.16.0.0/12` if no WSL distro on the hub needs the engine. A distro reaches it by the hub's
tailnet name, through Windows' Tailscale, and arrives from WSL's NAT range.

## 4. The vault fence (elevated)
Shut the agents' account out of the vault folder:
```powershell
icacls "<vault>" /deny "<agents>:(OI)(CI)F"
```
A deny entry wins over any allow, and `(OI)(CI)` carries it to every file and folder inside, `.praetorium\`
included. So the agents' account can't open a note, can't read the engine's state, and can't send the engine a stop
request. The engine runs as you, so it still serves the vault, and Obsidian keeps working.

Check it, signed in as the agents' account (or `runas /user:<agents> powershell` at the hub itself: from an SSH
session, Windows won't start a program as another account without its password):
```powershell
Get-Content "<vault>\<any note>.md"         # Access to the path is denied
prae search "anything"                      # works: through the engine
```
An agent's guardrail hook (if it has one) is a second layer. This one holds for whatever program the account runs.

## 5. Start at boot
```powershell
praetoriumd autostart install --vault "<vault>" --listen 127.0.0.1 --listen <tailnet address> --git-sync
```
- It checks everything `serve` would (the vault, the token file, the listen addresses, the repository) and refuses
  before registering anything.
- Then `schtasks` asks for **your Windows password**: with a Microsoft account, that account's password, not a PIN.
  Task Scheduler stores it so the engine can run at boot with nobody signed in; Praetorium never sees it. If
  `schtasks` refuses with "access is denied", run the command from an elevated PowerShell **as your own account**
  (your account must be an administrator). An elevated prompt opened with another administrator's name runs as
  that account, and `install` would then look for that account's token file and Python; if you must, pass
  `--user <you>` and `--token-file` with your own paths.
- Windows can't show you that password. If you've forgotten it (easy when you sign in with a PIN), reset it on
  Microsoft's account site, then sign in to the hub once with the new password while it's online, so Windows has it
  before `schtasks` checks it.
- It registers the task `Praetorium` and starts it. The task runs at boot, and every 5 minutes it starts the engine
  again if it isn't running (`--watchdog`). Task Scheduler doesn't restart a program that exits with an error by
  itself.
- The engine logs to `%LOCALAPPDATA%\praetorium\engine.log` (`--log-file`), rotated at 10 MB. A log file inside
  the vault is refused: git sync would push it.
- Install from `uv tool install`, as in step 1, not from a `uvx` run: the task keeps the path of the Python that
  installed it, and `uv cache clean` deletes uv's cache (`install` warns).
- `--logon interactive` needs no password but runs the engine only while you are signed in, in a console window
  on your desktop. Closing that window kills the engine outright, as Task Scheduler's End does.

Every option is in the [HTTP API](http-api.md), "Running it". Check the task:
```powershell
praetoriumd autostart status
$h = @{ Authorization = "Bearer <token>" }
Invoke-RestMethod http://127.0.0.1:7341/health -Headers $h
```
`/health` lists the addresses the engine is `listening` on, and any it is still `waiting` for.

After a reboot the engine usually starts before Tailscale has its address. It serves loopback at once, says
`waiting for http://<tailnet address>:7341`, and binds the address within 2 s of it appearing (`now listening on …` in
the log).

When you change your Windows password, run `autostart install` again with the same options: the stored one stops
working.

## 6. Stopping, upgrading, removing
`praetoriumd stop` runs from any PowerShell of yours. Every `schtasks /Change`, `schtasks /Run` and `autostart
remove` below needs an **elevated** PowerShell once the task was registered from one: an ordinary prompt gets
"access is denied" (seen on a hub).

| To | Run |
|---|---|
| Stop it cleanly (the last commit and push included) | `praetoriumd stop --vault "<vault>"` |
| Keep it stopped | `schtasks /Change /TN Praetorium /DISABLE`, then `praetoriumd stop --vault "<vault>"` |
| Start it again | `schtasks /Change /TN Praetorium /ENABLE`, then `schtasks /Run /TN Praetorium` |
| Upgrade | `schtasks /Change /TN Praetorium /DISABLE`, `praetoriumd stop --vault "<vault>"`, `uv tool upgrade praetorium`, then `schtasks /Change /TN Praetorium /ENABLE` and `schtasks /Run /TN Praetorium`. Stopping first lets uv replace a Python the engine would otherwise hold open |
| Remove | `praetoriumd autostart remove`, then `praetoriumd stop --vault "<vault>"` |

- **Don't stop it from Task Scheduler.** "End" (`Stop-ScheduledTask`, `schtasks /End`) kills the process outright,
  with no signal. Nothing written is lost (the files are on disk, and git sync's first commit after the next start
  takes them), but nothing is pushed until then.
- A reboot or shutdown kills it the same way.
- Only an account that can write the vault's `.praetorium\` folder can run `praetoriumd stop`, so the agents can't.

## 7. Git sync under the task
- **Git:** the task uses the machine's PATH, where Git for Windows' installer puts `git`.
- **Credentials:** the task runs as you, with your stored password, so Git Credential Manager and your SSH keys work
  as they do in your own shell.
- **Line endings:** Git for Windows' installer sets `core.autocrlf` for the whole machine. At start the engine logs
  which `core.autocrlf` and `core.eol` git applies to the vault and where each is set (`praetoriumd: git line
  endings: …`, also in `praetoriumd sync status`). They should match what you get in your own shell. The engine's
  writes keep each note's own line endings.

## 8. Checks on a new hub
1. `praetoriumd autostart status`: enabled, runs as your account (`Password`), `BootTrigger, TimeTrigger`, and an engine
   serving the vault.
2. `/health` from the hub: `listening` holds `127.0.0.1` and the tailnet address.
3. From another machine on the tailnet, and from a WSL distro on the hub: `prae search "anything"` with
   `PRAETORIUM_URL=http://<hub name>:7341`.
4. Signed in as the agents' account: `Get-Content` on a vault file and on `%APPDATA%\praetorium\tokens` in your
   profile are both denied, while `prae search` works.
5. Reboot. Within a minute of Tailscale coming up, step 3 works again with nobody signed in. The log shows
   `waiting for …`, then `now listening on …`.
6. Write through the engine, run `praetoriumd stop`: it prints git sync's last commit and push, and the remote has
   the write. `git ls-files --eol` shows the same line endings before and after.
