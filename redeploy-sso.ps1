<#
  redeploy-sso.ps1 - SWiSH PMO: deploy recipe of the SWiSH World single sign-on release (hub v9.30).

  DEPLOY-ALL.bat starts it in package mode (-Package / -Manifest): the library checks, backs up and copies the
  release files itself. redeploy-sso.bat next to this file starts it standalone: the files of this release must
  already be in the app folder, and a roll-back then covers the build output and the service, not source files.
  This file holds no secret and no deploy logic - all of that is in swish-deploy-lib.ps1 (same folder). It only
  describes SWiSH PMO. Every decision rests on the boot proof of PMO on the laptop (2026-12-05, facts file PMO.md;
  "facts N" = its section N).
  Exit codes: 0 OK, 1 ROLLED_BACK, 2 DOWN, 3 NOT_DEPLOYED (nothing changed), 4 SKIPPED (PMO is not installed here).
#>
param(
    [ValidateSet('Deploy', 'Probe', 'Describe')][string]$Mode = 'Deploy',
    [string]$Package = '', [string]$Manifest = '', [string]$ResultFile = '', [switch]$Force,
    # Overrides - the defaults are the production values. Tests and unusual servers pass others.
    [string]$Root = 'A:\PMO', [string]$Service = 'SwishPMO', [int]$Port = 8090,
    [string]$HubDir = 'A:\central-task-hub', [string]$BackupRoot = ''
)
# The library lies next to this file. If it is missing or cannot be loaded, nothing has run yet: exit code 3
# (NOT_DEPLOYED) - never 0, which would read as "OK" without a result file.
$SwishRecipeLibrary = Join-Path $PSScriptRoot 'swish-deploy-lib.ps1'
if (-not (Test-Path -LiteralPath $SwishRecipeLibrary -PathType Leaf)) { [Console]::Out.WriteLine('   FAIL - ' + $SwishRecipeLibrary + ' is missing (it belongs next to this script): copy the whole folder again. Nothing was changed.'); exit 3 }
try { . $SwishRecipeLibrary } catch { [Console]::Out.WriteLine('   FAIL - ' + $SwishRecipeLibrary + ' could not be loaded (' + ([string]$_.Exception.Message).Replace("`r", ' ').Replace("`n", ' ') + '): copy the whole folder again. Nothing was changed.'); exit 3 }
if ($null -eq (Get-Command -Name 'Invoke-SwishDeploy' -CommandType Function -ErrorAction SilentlyContinue)) { [Console]::Out.WriteLine('   FAIL - ' + $SwishRecipeLibrary + ' is not the SWiSH World deploy library (it has no Invoke-SwishDeploy): copy the whole folder again. Nothing was changed.'); exit 3 }

$app = @{
    Code = 'PMO'; Name = 'SWiSH PMO'
    # A:\PMO, NSSM service SwishPMO, port 8090: the owner's copy of the server folder (web.config: "runs as the NSSM
    # service SwishPMO on http://127.0.0.1:8090"; PORT=8090 in .env), facts 1. The service name was never checked on
    # the real server: when it does not exist, the library looks for the service that runs Root.
    Root = $Root; Service = $Service; Port = $Port
    # The service's working folder must be the app folder itself: PMO reads .env from its working folder only (facts 2).
    ServiceDirs = @($Root)
    Handoff = '/api/sso/handoff'; PublicUrl = 'https://pmo.swishhh.net'; HubDir = $HubDir; BackupRoot = $BackupRoot
    # Answers without sign-in in the old and the new build: 200 {"ok":true,...} after a SELECT 1, 503 when the
    # database does not answer within 3 s (facts 5). For the library any answer means "up"; PreCheck wants 200.
    HealthPath = '/api/health'
    # PMO opens its port only after it has connected to SQL Server and run its start-up statements (about 143); the
    # sign-on route answers the moment the port does. Laptop: 0.5-1.5 s, 9 s cold (x 3 = 27 s). How long the server's
    # database takes is unknown, so the library defaults stay (facts 5).
    HealthSeconds = 90; ProbeSeconds = 120
    # A:\PMO is not a git checkout: no .git in the owner's copy, not one of the three git apps (facts 8).
    Git = $null
    # The ORIGINAL build answers the handoff path with 401 as JSON {"error":"Sign in to continue."} (its requireAuth),
    # also when the two sign-on lines are present: only the content type tells it from the new route, which answers
    # 401 text/plain (facts 6-7). So a rolled-back or never-rebuilt PMO can never look READY.
    OldBuildHint = ('SWiSH PMO still answers like its previous build (401 as JSON, "Sign in to continue."): the restarted service does not serve the new build in ' + $Root + '\dist - it may start PMO from another folder or file.')
    # Look-only checks after the server-file check and BEFORE anything is changed (addendum D10). A refusal ends the
    # run as NOT_DEPLOYED: PMO keeps running as it is and its tile stays a plain link. They replace what version 1
    # left to the owner ("the SSO files were not copied yet", "create .env from .env.example first", "check PORT in
    # .env", "nssm get SwishPMO AppDirectory must say A:\PMO") and keep a deploy away from a database that is down.
    PreCheck = {
        $pmoRoot = [string]$S.Root
        $pmoEnv = [System.IO.Path]::Combine($pmoRoot, '.env')
        # 1. Standalone run only (no package): the files of this release must already be in the app folder, else the
        #    build would only make the previous version again. In package mode the library copies them after PreCheck.
        if ($S.Contains('Package') -and [string]$S['Package'] -eq '') {
            $pmoIndex = [System.IO.Path]::Combine($pmoRoot, 'server\index.ts')
            $pmoHere = [System.IO.File]::Exists([System.IO.Path]::Combine($pmoRoot, 'server\sso.ts')) -and
                       [System.IO.File]::Exists([System.IO.Path]::Combine($pmoRoot, 'server\routes\sso.ts')) -and
                       [System.IO.File]::Exists($pmoIndex)
            if ($pmoHere) { $pmoHere = ([System.IO.File]::ReadAllText($pmoIndex)).Contains("app.use('/api/sso', ssoRouter)") }
            if (-not $pmoHere) {
                Stop-SwishDeploy ('the files of this release are not in ' + $pmoRoot + ' (server\sso.ts, server\routes\sso.ts and the new server\index.ts are needed); DEPLOY-ALL.bat PMO copies them itself')
            }
        }
        # 2. PMO reads exactly one settings file: .env in its working folder (process.loadEnvFile, facts 2; never
        #    .env.bak-*, never .env.local). The server copy has it (49 lines, facts 2). Without it the two sign-on lines
        #    have nowhere to go, and creating it would be a guess about how this server configures PMO.
        if (-not [System.IO.File]::Exists($pmoEnv)) {
            Stop-SwishDeploy ('SWiSH PMO has no settings file ' + $pmoEnv + ' (the only settings file it reads), so the two sign-on lines have nowhere to go; send this result to Claude')
        }
        # 3. PMO listens on PORT of that file, 8090 when the line is missing (server/index.ts: Number(process.env.PORT
        #    ?? 8090), facts 1). Get-SwishEnvValue reads it as PMO's loader does (last line wins, quotes and an inline
        #    comment removed) except for a quoted value followed by more text: Node reads "8090" # text as 8090
        #    (measured with Node 24), so the part up to the closing quote is taken here (bug note PMO-1).
        #    Any other value means every check of this deploy would ask the wrong port.
        $pmoPort = Get-SwishEnvValue -Path $pmoEnv -Key 'PORT'
        $pmoHasPort = ($null -ne $pmoPort)
        if (-not $pmoHasPort) { $pmoPort = '8090' }
        $pmoPort = ([string]$pmoPort).Trim()
        if ($pmoPort -match '^(["''])(.*?)\1') { $pmoPort = ([string]$Matches[2]).Trim() }
        if (-not ($pmoPort -match '^[0-9]{1,9}$' -and [int]$pmoPort -eq [int]$S.Port)) {
            if (-not $pmoHasPort) { $pmoShown = 'has no PORT line, so SWiSH PMO listens on 8090' }
            elseif ($pmoPort -eq '') { $pmoShown = 'sets PORT to an empty value' }
            elseif ($pmoPort -match '^[0-9]{1,9}$') { $pmoShown = 'sets PORT to ' + $pmoPort }
            else { $pmoShown = 'sets PORT to a value that is not a port number' }
            Stop-SwishDeploy ($pmoEnv + ' ' + $pmoShown + ', but this deploy checks SWiSH PMO on port ' + $S.Port + '; send this result to Claude')
        }
        # 4. The service must start PMO IN the app folder - the working folder decides which .env is read (facts 1-2).
        #    The library also accepts a named service whose start command merely points into Root (addendum D14);
        #    for PMO that would put the sign-on lines where the app never reads them.
        $pmoDir = ([string](Get-SwishServiceAppDirectory -Name ([string]$S.Service))).Trim().Trim([char]34).Replace('/', '\').TrimEnd('\')
        if ($pmoDir -eq '') {
            Add-SwishNote ('the service ' + $S.Service + ' has no NSSM AppDirectory, so its working folder could not be checked (SWiSH PMO reads ' + $pmoEnv + ' only when it runs in ' + $pmoRoot + ').')
        } elseif (-not [string]::Equals($pmoDir, $pmoRoot.TrimEnd('\'), [System.StringComparison]::OrdinalIgnoreCase)) {
            Stop-SwishDeploy ('the service ' + $S.Service + ' starts SWiSH PMO in ' + $pmoDir + ', not in ' + $pmoRoot + ', so PMO would never read the sign-on lines in ' + $pmoEnv + '; send this result to Claude')
        }
        # 5. The database. PMO connects to SQL Server before it opens its port and exits when that fails (facts 5, D1):
        #    with the database down, the restart below would leave PMO down and its previous build could not start
        #    either. /api/health sends one SELECT 1: 200 = database answers, 503 = it does not (within 3 s). A service
        #    that is not RUNNING is not asked (the library notes that it was not running and does not ask it either).
        if ((Get-SwishServiceState -Name ([string]$S.Service)) -eq 'RUNNING') {
            $pmoUrl = 'http://127.0.0.1:' + $S.Port + '/api/health'
            $pmoHealth = $null
            # Up to 3 tries, 5 s apart, so a database that is busy for a moment does not stop the deploy.
            # Test-SwishHandoff = one plain GET (no redirect, no proxy, no token); only Status / State / Detail are used.
            for ($pmoTry = 1; $pmoTry -le 3; $pmoTry++) {
                $pmoHealth = Test-SwishHandoff -Url $pmoUrl -TimeoutSec 15
                if ([int]$pmoHealth.Status -eq 200) { break }
                if ($pmoTry -lt 3) { Start-Sleep -Seconds 5 }
            }
            if ([int]$pmoHealth.Status -eq 200) {
                Write-SwishLine ('   OK - SWiSH PMO and its database answer (' + $pmoUrl + ': HTTP 200).')
            } elseif ([int]$pmoHealth.Status -eq 503) {
                Stop-SwishDeploy ('SWiSH PMO is running, but its SQL Server database does not answer (' + $pmoUrl + ' still answered HTTP 503 after 3 tries, 5 s apart) and PMO cannot start again without it; run the deploy again once PMO works normally')
            } elseif ([string]$pmoHealth.State -eq 'NO_ANSWER') {
                Stop-SwishDeploy ('the service ' + $S.Service + ' is running, but SWiSH PMO does not answer on ' + $pmoUrl + ' (' + $pmoHealth.Detail + ', 3 tries, 5 s apart); send this result to Claude')
            } else {
                Add-SwishNote ($pmoUrl + ' answered ' + $pmoHealth.Detail + ' instead of HTTP 200 (3 tries), so the database of SWiSH PMO could not be checked before the deploy.')
            }
        }
    }
}

exit (Invoke-SwishDeploy -App $app -Mode $Mode -Package $Package -Manifest $Manifest -ResultFile $ResultFile `
                         -Force:$Force -Steps {
    # Order: everything up to the build runs while the OLD PMO keeps serving; the restart is the only downtime.

    # Settings first: the running process never re-reads .env (lines written while it runs change nothing until the
    # restart, facts 2) and the old build answers exactly the same with the lines present (facts 7). Exactly this one
    # file (-Files: it must exist). The server's .env has no TASK_HUB_* line today, so the library appends its comment
    # line and the two lines with the file's own CRLF; PMO's loader reads them (proved, facts 2).
    Step 'Sign-on settings' { Set-SwishSsoSettings -Files ([System.IO.Path]::Combine([string]$S.Root, '.env')) | Out-Null }

    # No new package in this release: package.json is unchanged and the new files import only node:crypto and express
    # (facts 3). -Needs = what "npm run build" and the new route load; when all of them are in node_modules nothing
    # is downloaded (expected). No dev packages (everything is in "dependencies"), no major version is required.
    # Never npm ci: the server copy has no package-lock.json (npm ci fails at once) and it deletes node_modules.
    Step 'Packages' {
        Install-SwishPackages -Dir '.' -Needs @(
            # vite build (client, vite.config.ts) and the packages the client imports
            'vite', '@vitejs/plugin-react', 'react', 'react-dom', 'motion', '@phosphor-icons/react',
            '@fontsource/ibm-plex-sans', '@fontsource/ibm-plex-sans-arabic',
            # tsc -p tsconfig.server.json (strict: every package the server imports needs its types) - express is
            # also what the new route uses at run time
            'typescript', '@types/node', 'express', '@types/express', 'mssql', '@types/mssql', 'nodemailer',
            '@types/nodemailer', 'pg', '@types/pg', 'cookie-parser', '@types/cookie-parser', 'compression',
            '@types/compression', 'bcryptjs', '@types/bcryptjs', 'exceljs', '@anthropic-ai/sdk')
    }

    # The steps above are cheap and change nothing when they are already done. A re-run of this release whose files,
    # settings and packages are all in place while PMO answers READY skips everything below (addendum D8):
    # "already deployed - nothing to do", no build, no restart.
    Skip-SwishIfCurrent

    # Built while the old version keeps serving (proved, facts 4): no file is locked, API calls and sign-ins go on;
    # only a page opened in the ~1.5 s in which vite empties and refills dist\client gets a 404. A FAILED build still
    # rewrites dist (vite empties dist\client first, tsc writes despite errors - proved), so dist is saved first and
    # a roll-back puts it back. dist is the only build output (the app also reads sql\, server\seeds\ and
    # server\templates\ from the source tree - the release changes none of them). No environment variable is needed:
    # the build reads no settings and gives the same result with NODE_ENV=production. Laptop 9-12 s; version 1
    # expected 1-3 minutes on the server; 20 minutes is the limit.
    # Proof that the NEW build was made: dist\server\routes\sso.js does not exist in the old build; dist\server\index.js
    # (it mounts /api/sso) and dist\client\index.html are rewritten by every build. Never dist\client\boot.js: it
    # keeps the time stamp of client\public\boot.js.
    Step 'Build the new version (SWiSH PMO keeps running)' {
        Save-SwishBuild -Paths 'dist'
        Invoke-SwishNpm -Dir '.' -Arguments 'run build' -TimeoutMin 20
        Assert-SwishBuilt -Paths 'dist\server\routes\sso.js', 'dist\server\index.js', 'dist\client\index.html'
    }

    # The only downtime: from the stop (at once - PMO has no shutdown handler) until the new process has connected to
    # SQL Server, run its start-up statements and listens; IIS answers 502 meanwhile. Sessions live in the database,
    # so people stay signed in (facts 5). The library then waits for the sign-on route (ProbeSeconds).
    Step 'Restart SWiSH PMO (the only downtime)' { Restart-SwishService }
})
