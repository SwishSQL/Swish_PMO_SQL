<#
  swish-deploy-lib.ps1 - the SWiSH World deploy library (deploy tooling v2, hub v9.30).

  ONE tested library for every deploy on the SWiSH World server. A recipe (redeploy-sso.ps1, or the hub's
  redeploy.ps1) dot-sources it and describes the app and its steps; all mechanics live here:

      . (Join-Path $PSScriptRoot 'swish-deploy-lib.ps1')
      exit (Invoke-SwishDeploy -App $app -Mode $Mode -Package $Package -Manifest $Manifest -ResultFile $ResultFile `
                               -Force:$Force -Steps {
        Step 'Sign-on settings' { Set-SwishSsoSettings -Files (Join-Path $S.Root '.env') | Out-Null }
        Step 'Stop the service' { Stop-SwishService }
        Step 'Build'            { Save-SwishBuild -Paths 'dist'; Invoke-SwishNpm -Dir '.' -Arguments 'run build' }
        Step 'Start the service'{ Start-SwishService }
      })

  Exit codes of a recipe:
      0 OK            deployed and verified (may carry notes / warnings)
      1 ROLLED_BACK   the deploy failed; the previous version was restored and is running (or was left stopped
                      because it was not running before)
      2 DOWN          the deploy failed and the app is NOT running
      3 NOT_DEPLOYED  nothing was changed
      4 SKIPPED       the app's folder does not exist on this server

  What a recipe author must know:
    * $S is the state of the run (a hashtable): $S.Code, $S.Name, $S.Root, $S.Service, $S.Port, $S.HubDir,
      $S.BackupDir, $S.App (the -App hashtable with every default filled in), $S.Notes, $S.Warnings, $S.TestMode.
      Package mode (spec addendum D7): $S.PackageMode ($true / $false), $S.Package and $S.Manifest (absolute
      paths; '' in a standalone run) and $S.ManifestData (the manifest as Read-SwishManifest returns it:
      @{ Path; Code; ServerFolder; BuiltAt; Release; Check; Files; Retire }; $null in a standalone run).
      $S.BackupDir is the backup folder of this run (it exists from engine step E5 on).
      Every path in $S is absolute (made so ONCE at the start from the process's current folder, D5).
      Read a key that may not exist as $S['Key'] (strict mode).
    * A variable set inside a Step block is gone when the block ends. Keep values in $S['MyName'].
    * Whatever a Step block writes to the pipeline is thrown away. Show text with Write-SwishLine,
      remember something for the RESULT table with Add-SwishNote, stop with Stop-SwishDeploy.
    * Nothing here ever prints a secret. Do not print one either (key NAMES and lengths only).
    * App.PreCheck (optional script block, spec addendum D10): the app's own checks, run after the manifest and
      the server files were checked and BEFORE anything is backed up or changed. It must only look.
      Stop-SwishDeploy '<why>' (or any error) in it ends the run NOT_DEPLOYED: "<why> - nothing was changed".
    * Skip-SwishIfCurrent (D8), placed in -Steps between the cheap steps (settings, packages) and the first step
      with downtime: when this release already ended OK on this server (<BackupRoot>\<CODE>\last-success.json),
      nothing had to be copied, no settings file and no package changed in this run, and the app runs and its
      sign-on route is READY, every step after it is skipped. The final check runs as usual; the result says
      "already deployed - nothing to do". Without the command nothing is ever skipped.

  Ready or not (spec addendum D2): ONE function, Update-SwishReady, decides it after a deploy (E8), in Probe mode
  and after a roll-back (R5): the local probe of the sign-on route says READY and the public check of
  App.PublicUrl did not answer BLOCKED. It writes the decision into the hub's gate file <HubDir>\sso-hold.json
  (addendum D1) through Update-SwishHold. The result JSON (spec 4.3) always carries git: { committed, pushed,
  note } (addendum D13); the git step fills it in when the app has an App.Git block.

  Sections of this file:
      (first part)                   constants, screen output, JSON, files, settings files, the secret, processes,
                                     services, HTTP checks, release files, builds and the engine (Invoke-SwishDeploy)
      GIT AND THE SIGN-ON GATE FILE  Invoke-SwishGitCommit (spec 10, addendum D13 and D15), Update-SwishHold and
                                     Read-SwishHold (spec 11, addendum D1)
      THE HUB .ENV MERGE             Get-SwishMergedEnvValue and Merge-SwishEnvFile (spec 12, addendum D4)

  Test hooks, honoured ONLY when SWISH_TEST_MODE is 1 (spec section 15, addendum D15): SWISH_SSO_SECRET_<CODE>,
  SWISH_TEST_SERVICES_REG, SWISH_TEST_PUBLIC_BASE and SWISH_TEST_GIT_TIMEOUT. In test mode nothing is sent to
  another computer: the public check asks only SWISH_TEST_PUBLIC_BASE on this computer, and the git step leaves a
  checkout alone whose remote is elsewhere.

  This file defines functions only. Loading it runs nothing but Set-StrictMode and the constants below.
  Windows PowerShell 5.1; the code also parses on PowerShell 3.0. ASCII only, CRLF line endings.

  Laptop tests: new app integrations\_shared\tests\run-all-tests.ps1 -WorkDir <scratch folder> -PortBase <port>
  (runs run-lib-tests.ps1, run-part2-tests.ps1 and the suites of the orchestrator and the package builder).
#>

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

# ---------------------------------------------------------------------------------------------------------------------
#  Constants and the (empty) state of a run
# ---------------------------------------------------------------------------------------------------------------------

$script:SwishLibVersion = '2.0'
$script:SwishExitCodes = @{ 'OK' = 0; 'ROLLED_BACK' = 1; 'DOWN' = 2; 'NOT_DEPLOYED' = 3; 'SKIPPED' = 4 }
$script:SwishSecretKey = 'TASK_HUB_SSO_SECRET'
$script:SwishCodeKey = 'TASK_HUB_SOURCE_CODE'
$script:SwishSettingsComment = '# SWiSH World single sign-on (added by the SWiSH World deploy)'
$script:SwishDefaultHubDir = 'A:\central-task-hub'
$script:SwishServicesKey = 'HKLM:\SYSTEM\CurrentControlSet\Services'
$script:SwishInvariant = [System.Globalization.CultureInfo]::InvariantCulture
# ISO-8859-1: every byte is one character and comes back as the same byte (spec 6.3). A character that is not
# a byte makes the encoder throw instead of writing a question mark.
$script:SwishLatin1 = [System.Text.Encoding]::GetEncoding(28591, (New-Object System.Text.EncoderExceptionFallback), (New-Object System.Text.DecoderExceptionFallback))
$script:SwishWhitespace = [char[]]@([char]32, [char]9, [char]13, [char]10, [char]11, [char]12)
$script:SwishEnvLineRegex = New-Object System.Text.RegularExpressions.Regex('^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_.\-]*)[ \t]*=(.*)$', ([System.Text.RegularExpressions.RegexOptions]'Singleline, CultureInvariant'))
$script:SwishInlineCommentRegex = New-Object System.Text.RegularExpressions.Regex('[ \t]+#.*$', ([System.Text.RegularExpressions.RegexOptions]'Singleline, CultureInvariant'))
# The white space of JavaScript (\s) as it appears in a line of a settings file: the character itself (UTF-16 files,
# or a single byte A0 / VT / FF), and - in a file read byte for byte ('bytes' / 'utf8bom') - the ISO-8859-1 view of
# its UTF-8 bytes (C2 A0 no-break space, EF BB BF byte-order mark, E2 80 A8 line separator, E3 80 80, ...).
$script:SwishNearSpace = '(?:[\t \x0B\x0C\xA0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]|\xC2\xA0|\xEF\xBB\xBF|\xE1\x9A\x80|\xE2\x80[\x80-\x8A\xA8\xA9\xAF]|\xE2\x81\x9F|\xE3\x80\x80)'
# A line that is NOT an active KEY=value line for this library but that some loader of the apps reads as one (ENV-2,
# ENV-6): such white space before the name or before the "=", or the form "KEY: value" (dotenv).
$script:SwishNearLineRegex = New-Object System.Text.RegularExpressions.Regex(('^' + $script:SwishNearSpace + '*(?:export' + $script:SwishNearSpace + '+)?([A-Za-z_][A-Za-z0-9_.\-]*)(?:' + $script:SwishNearSpace + '*=|:' + $script:SwishNearSpace + ')'), ([System.Text.RegularExpressions.RegexOptions]'Singleline, CultureInvariant'))
# KEY=value without "export" (spec addendum D11: the plain form of a settings line).
$script:SwishPlainLineRegex = New-Object System.Text.RegularExpressions.Regex('^[ \t]*([A-Za-z_][A-Za-z0-9_.\-]*)[ \t]*=(.*)$', ([System.Text.RegularExpressions.RegexOptions]'Singleline, CultureInvariant'))

$script:Swish = $null            # the state of the running deploy ($S inside a recipe)
$script:SwishSecretValue = ''    # the sign-on secret of the current app, once it was read (never printed)
$script:SwishScrub = @()         # texts that must never reach the screen or a result file
$script:SwishToolCache = @{}     # sc.exe, npm, ... -> full path
$script:SwishKillDepth = 0
$script:SwishNativeExit = $null  # the exit code of the last program Invoke-SwishNative waited for ($null: none)

# ---------------------------------------------------------------------------------------------------------------------
#  Screen output, notes, failures
# ---------------------------------------------------------------------------------------------------------------------

function Register-SwishSecretText {
    # Remembers a text that must never be shown: Write-SwishLine and the result file replace it.
    param([string]$Text)
    if ([string]::IsNullOrEmpty($Text)) { return }
    if ($Text.Length -lt 16) { return }
    foreach ($known in @($script:SwishScrub)) { if ($known -ceq $Text) { return } }
    $script:SwishScrub = @($script:SwishScrub) + @($Text)
}

function Protect-SwishText {
    # The text with every registered secret replaced. Returns '' for nothing.
    param([AllowNull()][AllowEmptyString()][string]$Text)
    if ([string]::IsNullOrEmpty($Text)) { return '' }
    $clean = $Text
    foreach ($known in @($script:SwishScrub)) {
        if ($known -and $clean.Contains($known)) { $clean = $clean.Replace($known, '[secret hidden]') }
    }
    return $clean
}

function ConvertTo-SwishOneLine {
    # One line of text: line breaks and tabs become spaces, the ends are trimmed.
    param([AllowNull()][AllowEmptyString()][string]$Text)
    if ([string]::IsNullOrEmpty($Text)) { return '' }
    return ([regex]::Replace($Text, '[\r\n\t]+', ' ')).Trim()
}

function ConvertTo-SwishAscii {
    # Plain ASCII (spec section 2: screen text is plain ASCII): tabs and line breaks stay, every other character
    # outside 32-126 becomes '?'.
    param([AllowNull()][AllowEmptyString()][string]$Text)
    if ([string]::IsNullOrEmpty($Text)) { return '' }
    return [regex]::Replace($Text, '[^\x20-\x7E\t\r\n]', '?')
}

function ConvertTo-SwishNoteText {
    # The form in which a NOTE / WARNING is shown and stored: one line, plain ASCII, registered secrets hidden.
    param([AllowNull()][AllowEmptyString()][string]$Text)
    return (ConvertTo-SwishAscii (ConvertTo-SwishOneLine (Protect-SwishText $Text)))
}

function Write-SwishLine {
    # One line on the screen: plain ASCII, registered secrets hidden. [Console]::Out behaves the same on a
    # console, in a pipe and in a file and keeps its place between the lines child programs write. Never throws.
    param([Parameter(Position = 0)][AllowNull()][AllowEmptyString()][string]$Text = '')
    try { [Console]::Out.WriteLine((ConvertTo-SwishAscii (Protect-SwishText $Text))) } catch { }
}

function Add-SwishNote {
    # A NOTE or a WARNING: shown at once and collected for the result (notes / warnings of the RESULT table) when
    # a deploy is running. Never throws.
    param([Parameter(Position = 0)][AllowNull()][AllowEmptyString()][string]$Text = '', [switch]$Warning)
    $line = ''
    try { $line = ConvertTo-SwishNoteText $Text } catch { $line = '' }
    if ($line -eq '') { return }
    if ($Warning) { Write-SwishLine ('   WARNING - ' + $line) } else { Write-SwishLine ('   NOTE - ' + $line) }
    try {
        if ($script:Swish -is [System.Collections.IDictionary]) {
            $key = 'Notes'
            if ($Warning) { $key = 'Warnings' }
            $old = @()
            if ($script:Swish.Contains($key) -and $null -ne $script:Swish[$key]) { $old = @($script:Swish[$key]) }
            $script:Swish[$key] = $old + @($line)
        }
    } catch { }
}

function New-SwishFailure {
    # An exception that stands for a clean, expected failure: only its message is shown, no position.
    # -State NOT_DEPLOYED / SKIPPED marks an early stop of the engine (nothing was changed).
    # -Shown: the details are already on the screen; the engine does not print its FAIL line again.
    param([string]$Message = 'the deploy was stopped', [string]$State = '', [switch]$Shown)
    $failure = New-Object System.InvalidOperationException -ArgumentList $Message
    $failure.Data['SwishClean'] = $true
    if ($State) { $failure.Data['SwishState'] = $State }
    if ($Shown) { $failure.Data['SwishShown'] = $true }
    return $failure
}

function Stop-SwishDeploy {
    # Stops the deploy with a clean failure (the engine rolls back when something was already changed).
    param([Parameter(Position = 0)][string]$Message = 'the deploy was stopped')
    throw (New-SwishFailure -Message $Message)
}

function Get-SwishErrorInfo {
    # What to show for a caught error: @{ Clean; State; Shown; Message; Position (string[]) }.
    # A clean failure shows its message only; an unexpected PowerShell error also shows where it happened
    # (the first two lines of PositionMessage), never a wall of red.
    param($ErrorRecord)
    $info = @{ Clean = $false; State = ''; Shown = $false; Message = 'unknown error'; Position = @() }
    if ($null -eq $ErrorRecord) { return $info }
    $top = $null
    if ($ErrorRecord -is [System.Exception]) { $top = $ErrorRecord }
    else { try { $top = $ErrorRecord.Exception } catch { $top = $null } }
    $walk = $top
    while ($null -ne $walk) {
        if ($null -ne $walk.Data -and $walk.Data.Contains('SwishClean')) {
            $info.Clean = $true
            if ($walk.Data.Contains('SwishState')) { $info.State = [string]$walk.Data['SwishState'] }
            if ($walk.Data.Contains('SwishShown')) { $info.Shown = $true }
            $top = $walk
            break
        }
        $walk = $walk.InnerException
    }
    if (-not $info.Clean) {
        # A .NET error arrives wrapped (Exception calling "Replace" with "4" argument(s): "..."): show its cause.
        $depth = 0
        while ($null -ne $top -and $depth -lt 8 -and $null -ne $top.InnerException) {
            $wrapper = ($top -is [System.Management.Automation.MethodInvocationException]) -or
                       ($top -is [System.Management.Automation.SetValueInvocationException]) -or
                       ($top -is [System.Management.Automation.GetValueInvocationException]) -or
                       ($top -is [System.Reflection.TargetInvocationException])
            if (-not $wrapper) { break }
            $top = $top.InnerException
            $depth++
        }
    }
    if ($null -ne $top) { $info.Message = ConvertTo-SwishOneLine (Protect-SwishText ([string]$top.Message)) }
    else { $info.Message = ConvertTo-SwishOneLine (Protect-SwishText ([string]$ErrorRecord)) }
    if ($info.Message -eq '') { $info.Message = 'unknown error' }
    if (-not $info.Clean -and -not ($ErrorRecord -is [System.Exception])) {
        try {
            $where = [string]$ErrorRecord.InvocationInfo.PositionMessage
            $lines = @()
            foreach ($part in ($where -split "`r?`n")) {
                $text = $part.TrimEnd()
                if ($text.Trim() -eq '') { continue }
                if ($text.Trim() -match '^\+\s*~+$') { continue }
                $lines += (Protect-SwishText $text)
                if ($lines.Count -ge 2) { break }
            }
            $info.Position = $lines
        } catch { $info.Position = @() }
    }
    return $info
}

function Get-SwishRun {
    # The state of the running deploy; a clean failure when no deploy is running.
    if ($null -eq $script:Swish) { throw (New-SwishFailure -Message 'this function can only be used inside a deploy (Invoke-SwishDeploy)') }
    return $script:Swish
}

function Test-SwishTestMode {
    # True only when SWISH_TEST_MODE is 1: the test hooks of spec section 15 are honoured then and nothing is
    # sent to another computer (addendum D15).
    return ([string]$env:SWISH_TEST_MODE -eq '1')
}

function Test-SwishLoopbackHost {
    # True for a host name that means this computer: localhost or a loopback address (127.x.x.x, ::1 in any
    # spelling, with or without brackets).
    param([AllowNull()][AllowEmptyString()][string]$HostName)
    $name = ([string]$HostName).Trim().TrimStart('[').TrimEnd(']')
    if ($name -ieq 'localhost') { return $true }
    $address = $null
    if (-not [System.Net.IPAddress]::TryParse($name, [ref]$address)) { return $false }
    return [System.Net.IPAddress]::IsLoopback($address)
}

function Test-SwishLoopbackUrl {
    # True when an absolute address (http://..., https://...) points at this computer (Test-SwishLoopbackHost).
    param([AllowNull()][AllowEmptyString()][string]$Url)
    $uri = $null
    try { $uri = New-Object System.Uri -ArgumentList ([string]$Url) } catch { return $false }
    if (-not $uri.IsAbsoluteUri) { return $false }
    return (Test-SwishLoopbackHost $uri.Host)
}

function Format-SwishStamp {
    # A date in a fixed form whatever the Windows language and calendar are.
    param([DateTime]$When, [string]$Format = 'yyyy-MM-ddTHH:mm:ssK')
    return $When.ToString($Format, $script:SwishInvariant)
}

# ---------------------------------------------------------------------------------------------------------------------
#  JSON (own writer: exact arrays, ASCII output, key order kept; reader without the 2 MB limit of ConvertFrom-Json)
# ---------------------------------------------------------------------------------------------------------------------

function ConvertTo-SwishJsonString {
    # A JSON string literal of the text in plain ASCII: quotes, back slashes and control characters escaped,
    # every character outside 32-126 written as \uXXXX. $null and '' give "".
    param([AllowNull()][AllowEmptyString()][string]$Text)
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append('"')
    if (-not [string]::IsNullOrEmpty($Text)) {
        foreach ($ch in $Text.ToCharArray()) {
            $c = [int]$ch
            if ($c -eq 34) { [void]$sb.Append('\"') }
            elseif ($c -eq 92) { [void]$sb.Append('\\') }
            elseif ($c -eq 10) { [void]$sb.Append('\n') }
            elseif ($c -eq 13) { [void]$sb.Append('\r') }
            elseif ($c -eq 9) { [void]$sb.Append('\t') }
            elseif ($c -lt 32 -or $c -gt 126) { [void]$sb.Append('\u' + $c.ToString('x4', $script:SwishInvariant)) }
            else { [void]$sb.Append($ch) }
        }
    }
    [void]$sb.Append('"')
    return $sb.ToString()
}

function Add-SwishJsonValue {
    # Appends one value as JSON to $Builder (used by ConvertTo-SwishJson): arrays stay arrays (also with one or no
    # element), hashtables keep their key order, everything else becomes a string, number, true / false or null.
    param([System.Text.StringBuilder]$Builder, $Value, [string]$Pad, [bool]$Compact)
    $nl = "`n"
    $step = '  '
    if ($null -eq $Value) { [void]$Builder.Append('null'); return }
    if ($Value -is [bool]) { if ($Value) { [void]$Builder.Append('true') } else { [void]$Builder.Append('false') }; return }
    if ($Value -is [string] -or $Value -is [char]) { [void]$Builder.Append((ConvertTo-SwishJsonString ([string]$Value))); return }
    if ($Value -is [int] -or $Value -is [long] -or $Value -is [int16] -or $Value -is [byte] -or $Value -is [uint32] -or $Value -is [uint16] -or $Value -is [uint64]) {
        [void]$Builder.Append(([System.IConvertible]$Value).ToString($script:SwishInvariant)); return
    }
    if ($Value -is [double] -or $Value -is [single] -or $Value -is [decimal]) {
        [void]$Builder.Append(([System.IConvertible]$Value).ToString($script:SwishInvariant)); return
    }
    if ($Value -is [DateTime]) { [void]$Builder.Append((ConvertTo-SwishJsonString (Format-SwishStamp $Value))); return }
    if ($Value -is [System.Collections.IDictionary]) {
        $keys = @($Value.Keys)
        if ($keys.Count -eq 0) { [void]$Builder.Append('{}'); return }
        [void]$Builder.Append('{')
        $first = $true
        foreach ($key in $keys) {
            if (-not $first) { [void]$Builder.Append(',') }
            $first = $false
            if ($Compact) { [void]$Builder.Append((ConvertTo-SwishJsonString ([string]$key))); [void]$Builder.Append(':') }
            else { [void]$Builder.Append($nl + $Pad + $step + (ConvertTo-SwishJsonString ([string]$key)) + ': ') }
            Add-SwishJsonValue -Builder $Builder -Value $Value[$key] -Pad ($Pad + $step) -Compact $Compact
        }
        if (-not $Compact) { [void]$Builder.Append($nl + $Pad) }
        [void]$Builder.Append('}')
        return
    }
    if ($Value -is [System.Collections.IEnumerable]) {
        $items = @($Value)
        if ($items.Count -eq 0) { [void]$Builder.Append('[]'); return }
        [void]$Builder.Append('[')
        $first = $true
        foreach ($item in $items) {
            if (-not $first) { [void]$Builder.Append(',') }
            $first = $false
            if (-not $Compact) { [void]$Builder.Append($nl + $Pad + $step) }
            Add-SwishJsonValue -Builder $Builder -Value $item -Pad ($Pad + $step) -Compact $Compact
        }
        if (-not $Compact) { [void]$Builder.Append($nl + $Pad) }
        [void]$Builder.Append(']')
        return
    }
    [void]$Builder.Append((ConvertTo-SwishJsonString ([string]$Value)))
}

function ConvertTo-SwishJson {
    # JSON text of hashtables / ordered dictionaries / arrays / strings / numbers / booleans / $null.
    # Pure ASCII (other characters are written as \uXXXX), LF line breaks, -Compact = one line.
    param($Value, [switch]$Compact)
    $sb = New-Object System.Text.StringBuilder
    Add-SwishJsonValue -Builder $sb -Value $Value -Pad '' -Compact ([bool]$Compact)
    return $sb.ToString()
}

function ConvertTo-SwishPlainValue {
    # Parsed JSON as plain values: an object becomes an ordered dictionary (case-sensitive keys, in the order
    # of the text), an array becomes object[]. The dictionaries the .NET reader returns cannot be asked
    # .Contains(key) from PowerShell, so nothing of them is handed on.
    param($Value)
    if ($null -eq $Value) { return $null }
    if ($Value -is [string]) { return $Value }
    if ($Value -is [System.Collections.IDictionary]) {
        $map = New-Object System.Collections.Specialized.OrderedDictionary
        foreach ($key in @($Value.Keys)) { $map[[string]$key] = (ConvertTo-SwishPlainValue $Value[$key]) }
        return $map
    }
    if ($Value -is [System.Collections.IEnumerable]) {
        $list = New-Object System.Collections.ArrayList
        foreach ($item in $Value) { [void]$list.Add((ConvertTo-SwishPlainValue $item)) }
        return , $list.ToArray()
    }
    return $Value
}

function ConvertFrom-SwishJson {
    # Parsed JSON: objects are ordered dictionaries (case-sensitive keys), arrays are object[].
    param([AllowEmptyString()][string]$Text)
    Add-Type -AssemblyName System.Web.Extensions
    $reader = New-Object System.Web.Script.Serialization.JavaScriptSerializer
    $reader.MaxJsonLength = [int]::MaxValue
    $reader.RecursionLimit = 64
    $parsed = $reader.DeserializeObject($Text)
    $plain = ConvertTo-SwishPlainValue $parsed
    return , $plain
}

function Read-SwishJsonFile {
    # A JSON file as hashtables and arrays (ConvertFrom-SwishJson); a UTF-8 BOM is skipped. Throws when the file
    # cannot be read or is not valid JSON.
    param([string]$Path)
    $bytes = Read-SwishBytes -Path $Path
    $start = 0
    if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) { $start = 3 }
    $text = (New-Object System.Text.UTF8Encoding -ArgumentList $false).GetString($bytes, $start, $bytes.Length - $start)
    $parsed = ConvertFrom-SwishJson -Text $text
    return , $parsed
}

function Test-SwishMapKey {
    # True when a dictionary (hashtable, ordered dictionary, parsed JSON object) has the key.
    param($Map, [string]$Key)
    if ($null -eq $Map) { return $false }
    if (-not ($Map -is [System.Collections.IDictionary])) { return $false }
    if ($Map -is [System.Collections.Hashtable]) { return [bool]$Map.ContainsKey($Key) }
    try { return [bool]$Map.Contains($Key) } catch { }
    try { return [bool]$Map.ContainsKey($Key) } catch { }
    return $false
}

function Get-SwishMapValue {
    # A value of a dictionary (hashtable or parsed JSON object), or -Default when the key is missing or null.
    param($Map, [string]$Key, $Default = $null)
    if ($null -eq $Map) { return $Default }
    if (-not (Test-SwishMapKey $Map $Key)) { return $Default }
    $value = $Map[$Key]
    if ($null -eq $value) { return $Default }
    return , $value
}

function Get-SwishMapList {
    # A list value of a dictionary as separate pipeline items (nothing when missing). Use as @(Get-SwishMapList ...).
    param($Map, [string]$Key)
    if ($null -eq $Map) { return }
    if (-not (Test-SwishMapKey $Map $Key)) { return }
    $value = $Map[$Key]
    if ($null -eq $value) { return }
    if ($value -is [string]) { return $value }
    if ($value -is [System.Collections.IDictionary]) { return , $value }
    if ($value -is [System.Collections.IEnumerable]) { foreach ($item in $value) { , $item }; return }
    return $value
}

# ---------------------------------------------------------------------------------------------------------------------
#  Files: bytes, SHA-256, atomic write, in-place write
# ---------------------------------------------------------------------------------------------------------------------

function ConvertTo-SwishFullPath {
    # An absolute path without a trailing back slash ('' stays ''). A relative path is taken from the PROCESS'S
    # current folder ([IO.Path]::GetFullPath), never from PowerShell's location: started in a folder whose name
    # holds [ or ], PowerShell's $PWD silently becomes $PSHOME while the process folder stays right (addendum D5).
    param([AllowNull()][AllowEmptyString()][string]$Path)
    if ([string]::IsNullOrEmpty($Path)) { return '' }
    $p = $Path.Trim().Trim([char]34)
    if ($p -eq '') { return '' }
    $p = [System.IO.Path]::GetFullPath($p.Replace('/', '\'))
    $root = [System.IO.Path]::GetPathRoot($p)
    if ($p.Length -gt $root.Length) { $p = $p.TrimEnd('\') }
    return $p
}

function Open-SwishReadStream {
    # A file opened for reading with sharing as wide as Windows allows. While another program holds it without
    # read sharing (a sharing violation), the open is tried 3 times in all, 1 s apart (SPEC 5); any other error
    # (not found, no access) at once.
    param([string]$Path)
    $share = [System.IO.FileShare]'ReadWrite, Delete'
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try { return (New-Object System.IO.FileStream -ArgumentList $Path, ([System.IO.FileMode]::Open), ([System.IO.FileAccess]::Read), $share) }
        catch {
            if ($attempt -ge 3 -or -not (Test-SwishSharingError $_)) { throw }
        }
        Start-Sleep -Seconds 1
    }
}

function Read-SwishBytes {
    # Every byte of a file. Other programs may have the file open (read sharing is as wide as Windows allows; a
    # sharing violation is retried, Open-SwishReadStream).
    param([string]$Path)
    $stream = Open-SwishReadStream -Path $Path
    try {
        $length = [int]$stream.Length
        $bytes = New-Object byte[] $length
        $done = 0
        while ($done -lt $length) {
            $got = $stream.Read($bytes, $done, $length - $done)
            if ($got -le 0) { break }
            $done += $got
        }
        if ($done -ne $length) { throw (New-Object System.IO.IOException -ArgumentList ('could not read all of ' + $Path)) }
    } finally { $stream.Dispose() }
    return , $bytes
}

function Test-SwishBytesEqual {
    # True when both byte arrays hold exactly the same bytes ($null counts as empty).
    param([byte[]]$Left, [byte[]]$Right)
    if ($null -eq $Left) { $Left = New-Object byte[] 0 }
    if ($null -eq $Right) { $Right = New-Object byte[] 0 }
    if ($Left.Length -ne $Right.Length) { return $false }
    if ($Left.Length -eq 0) { return $true }
    $a = $script:SwishLatin1.GetString($Left)
    $b = $script:SwishLatin1.GetString($Right)
    return ([string]::CompareOrdinal($a, $b) -eq 0)
}

function New-SwishSha256 {
    # The Windows (FIPS-validated) SHA-256 when it is there, else the managed one.
    try { return (New-Object System.Security.Cryptography.SHA256CryptoServiceProvider) }
    catch { return [System.Security.Cryptography.SHA256]::Create() }
}

function Get-SwishSha256Bytes {
    # SHA-256 of a byte array as lower-case hex.
    param([byte[]]$Bytes)
    if ($null -eq $Bytes) { $Bytes = New-Object byte[] 0 }
    $sha = New-SwishSha256
    try { $hash = $sha.ComputeHash($Bytes) } finally { $sha.Clear() }
    return ([System.BitConverter]::ToString($hash)).Replace('-', '').ToLowerInvariant()
}

function Get-SwishSha256 {
    # SHA-256 of a file as lower-case hex. -NormalizeLf: of the file with every CRLF turned into LF.
    param([string]$Path, [switch]$NormalizeLf)
    if ($NormalizeLf) {
        $bytes = Read-SwishBytes -Path $Path
        if ($bytes.Length -gt 0) {
            $text = $script:SwishLatin1.GetString($bytes)
            if ($text.Contains("`r`n")) { $bytes = $script:SwishLatin1.GetBytes($text.Replace("`r`n", "`n")) }
        }
        return (Get-SwishSha256Bytes -Bytes $bytes)
    }
    $stream = Open-SwishReadStream -Path $Path
    $sha = New-SwishSha256
    try { $hash = $sha.ComputeHash($stream) } finally { $sha.Clear(); $stream.Dispose() }
    return ([System.BitConverter]::ToString($hash)).Replace('-', '').ToLowerInvariant()
}

function Test-SwishSharingError {
    # True for an error another program causes by having the file open (worth a retry).
    param($ErrorRecord)
    $walk = $null
    if ($ErrorRecord -is [System.Exception]) { $walk = $ErrorRecord } else { try { $walk = $ErrorRecord.Exception } catch { $walk = $null } }
    while ($null -ne $walk) {
        if ($walk -is [System.IO.IOException]) {
            if ($walk -is [System.IO.FileNotFoundException]) { return $false }
            if ($walk -is [System.IO.DirectoryNotFoundException]) { return $false }
            if ($walk -is [System.IO.PathTooLongException]) { return $false }
            return $true
        }
        $walk = $walk.InnerException
    }
    return $false
}

function Write-SwishFileAtomic {
    # Writes a file so that a reader sees either the old or the new content, never half of it: a temporary file
    # in the same folder, flushed to disk, then swapped in (retried 5 x 200 ms when another program has the
    # file open). A read-only target is replaced and stays read-only. Creates the file when it does not exist.
    param([string]$Path, [byte[]]$Bytes)
    Assert-SwishMayChange -Command 'Write-SwishFileAtomic'
    if ([string]::IsNullOrEmpty($Path)) { throw (New-SwishFailure -Message 'Write-SwishFileAtomic: no path was given') }
    if ($null -eq $Bytes) { $Bytes = New-Object byte[] 0 }
    $folder = [System.IO.Path]::GetDirectoryName($Path)
    $name = [System.IO.Path]::GetFileName($Path)
    $temp = [System.IO.Path]::Combine($folder, ('.' + $name + '.swish-' + [System.Diagnostics.Process]::GetCurrentProcess().Id + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8) + '.tmp'))
    $wasReadOnly = $false
    $oldAttributes = $null
    try {
        $stream = New-Object System.IO.FileStream -ArgumentList $temp, ([System.IO.FileMode]::CreateNew), ([System.IO.FileAccess]::Write), ([System.IO.FileShare]::None)
        try { $stream.Write($Bytes, 0, $Bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
        if ([System.IO.File]::Exists($Path)) {
            $oldAttributes = [System.IO.File]::GetAttributes($Path)
            if (([int]$oldAttributes -band [int][System.IO.FileAttributes]::ReadOnly) -ne 0) {
                $wasReadOnly = $true
                [System.IO.File]::SetAttributes($Path, [System.IO.FileAttributes]([int]$oldAttributes -band (-bnot [int][System.IO.FileAttributes]::ReadOnly)))
            }
        }
        $attempt = 0
        while ($true) {
            $attempt++
            try {
                if ([System.IO.File]::Exists($Path)) { [System.IO.File]::Replace($temp, $Path, [NullString]::Value, $true) }
                else { [System.IO.File]::Move($temp, $Path) }
                break
            } catch {
                if ($attempt -ge 6) {
                    # Last resort for a volume without ReplaceFile: copy over the target (not atomic, never loses it).
                    if ((Test-SwishSharingError $_) -or -not [System.IO.File]::Exists($temp)) { throw }
                    [System.IO.File]::Copy($temp, $Path, $true)
                    break
                }
                Start-Sleep -Milliseconds 200
            }
        }
    } finally {
        try { if ([System.IO.File]::Exists($temp)) { [System.IO.File]::Delete($temp) } } catch { }
        if ($wasReadOnly) {
            try { [System.IO.File]::SetAttributes($Path, [System.IO.FileAttributes]([int][System.IO.File]::GetAttributes($Path) -bor [int][System.IO.FileAttributes]::ReadOnly)) } catch { }
        }
    }
}

function Write-SwishBytesOver {
    # Replaces the content of an EXISTING file through the file itself (FileMode.Open + SetLength(0)): works
    # for hidden files and keeps the permissions. Opening is tried 3 times when another program has it open.
    param([string]$Path, [byte[]]$Bytes)
    if ($null -eq $Bytes) { $Bytes = New-Object byte[] 0 }
    $stream = $null
    $attempt = 0
    while ($true) {
        $attempt++
        try {
            $stream = New-Object System.IO.FileStream -ArgumentList $Path, ([System.IO.FileMode]::Open), ([System.IO.FileAccess]::Write), ([System.IO.FileShare]::Read)
            break
        } catch {
            if ($attempt -ge 3 -or -not (Test-SwishSharingError $_)) { throw }
            Start-Sleep -Milliseconds 500
        }
    }
    try {
        $stream.SetLength(0)
        $stream.Write($Bytes, 0, $Bytes.Length)
        $stream.Flush($true)
    } finally { $stream.Dispose() }
}

function Write-SwishFileInPlace {
    # The writing rules of spec 6.3 for an existing file: remember and clear ReadOnly, write through the
    # existing file, read back and compare; on any error write the original bytes back (3 tries) and fail;
    # the attributes are restored either way.
    param([string]$Path, [byte[]]$Bytes)
    Assert-SwishMayChange -Command 'Write-SwishFileInPlace'
    if ($null -eq $Bytes) { $Bytes = New-Object byte[] 0 }
    if (-not [System.IO.File]::Exists($Path)) { throw (New-SwishFailure -Message ($Path + ' does not exist')) }
    $original = Read-SwishBytes -Path $Path
    $attributes = [System.IO.File]::GetAttributes($Path)
    $readOnly = (([int]$attributes -band [int][System.IO.FileAttributes]::ReadOnly) -ne 0)
    if ($readOnly) {
        [System.IO.File]::SetAttributes($Path, [System.IO.FileAttributes]([int]$attributes -band (-bnot [int][System.IO.FileAttributes]::ReadOnly)))
    }
    try {
        $problem = ''
        try {
            Write-SwishBytesOver -Path $Path -Bytes $Bytes
            $back = Read-SwishBytes -Path $Path
            if (-not (Test-SwishBytesEqual -Left $back -Right $Bytes)) { $problem = 'the file read back is not what was written' }
        } catch {
            $problem = (Get-SwishErrorInfo $_).Message
            if ($problem -eq '') { $problem = 'write error' }
        }
        if ($problem -ne '') {
            $restored = $false
            for ($try = 0; $try -lt 3 -and -not $restored; $try++) {
                # first look: a write that could not even open the file (another program holds it, no right to
                # write) changed nothing - then there is nothing to put back
                try { $restored = (Test-SwishBytesEqual -Left (Read-SwishBytes -Path $Path) -Right $original) } catch { $restored = $false }
                if ($restored) { continue }
                try {
                    Write-SwishBytesOver -Path $Path -Bytes $original
                    $restored = (Test-SwishBytesEqual -Left (Read-SwishBytes -Path $Path) -Right $original)
                } catch { $restored = $false }
                if (-not $restored) { Start-Sleep -Milliseconds 400 }
            }
            if ($restored) { throw (New-SwishFailure -Message ('could not write ' + $Path + ' (' + $problem + '); the file was left exactly as it was')) }
            # The file really differs from before and could not be put back: keep its previous content next to it,
            # in a file of its own (an earlier copy is never overwritten).
            $rescue = ''
            for ($n = 1; $n -le 20 -and $rescue -eq ''; $n++) {
                $name = $Path + '.swish-before-deploy'
                if ($n -gt 1) { $name = $name + '-' + $n }
                if ([System.IO.File]::Exists($name) -or [System.IO.Directory]::Exists($name)) { continue }
                try {
                    $stream = New-Object System.IO.FileStream -ArgumentList $name, ([System.IO.FileMode]::CreateNew), ([System.IO.FileAccess]::Write), ([System.IO.FileShare]::None)
                    try { $stream.Write($original, 0, $original.Length); $stream.Flush($true) } finally { $stream.Dispose() }
                    $rescue = $name
                } catch { $n = 99 }
            }
            if ($rescue -ne '') { throw (New-SwishFailure -Message ('could not write ' + $Path + ' (' + $problem + ') and could not put its previous content back. The previous content is in ' + $rescue + ' - copy it back by hand, then delete ' + $rescue + ' (it holds the app''s secrets)')) }
            throw (New-SwishFailure -Message ('could not write ' + $Path + ' (' + $problem + ') and could not put its previous content back - check this file by hand'))
        }
    } finally {
        if ($readOnly) { try { [System.IO.File]::SetAttributes($Path, $attributes) } catch { } }
    }
}

function Remove-SwishFile {
    # Deletes one file (also a read-only one). Nothing happens when it is not there.
    param([string]$Path)
    if (-not [System.IO.File]::Exists($Path)) { return }
    $attributes = [System.IO.File]::GetAttributes($Path)
    if (([int]$attributes -band [int][System.IO.FileAttributes]::ReadOnly) -ne 0) {
        [System.IO.File]::SetAttributes($Path, [System.IO.FileAttributes]([int]$attributes -band (-bnot [int][System.IO.FileAttributes]::ReadOnly)))
    }
    [System.IO.File]::Delete($Path)
}

# ---------------------------------------------------------------------------------------------------------------------
#  Settings files (.env): byte-exact reading and writing (spec 6.3)
# ---------------------------------------------------------------------------------------------------------------------

function ConvertFrom-SwishFileBytes {
    # The text of a settings file for the given kind (see Read-SwishTextFile). The exact inverse of
    # ConvertTo-SwishFileBytes: every byte comes back unchanged.
    param([byte[]]$Bytes, [string]$Kind = 'bytes')
    if ($null -eq $Bytes) { $Bytes = New-Object byte[] 0 }
    if ($Kind -eq 'utf16le' -or $Kind -eq 'utf16be') {
        $count = $Bytes.Length - 2
        if ($count -lt 0 -or ($count % 2) -ne 0) { throw (New-SwishFailure -Message 'the file is UTF-16 but has an odd number of bytes (it is damaged)') }
        $encoding = New-Object System.Text.UnicodeEncoding -ArgumentList ($Kind -eq 'utf16be'), $false
        $text = $encoding.GetString($Bytes, 2, $count)
        # Refuse a file this encoding cannot give back byte for byte (a broken surrogate pair).
        $again = $encoding.GetBytes($text)
        $body = New-Object byte[] $count
        [System.Array]::Copy($Bytes, 2, $body, 0, $count)
        if (-not (Test-SwishBytesEqual -Left $again -Right $body)) { throw (New-SwishFailure -Message 'the file is not valid UTF-16 (it is damaged)') }
        return $text
    }
    if ($Kind -eq 'utf8bom') { return $script:SwishLatin1.GetString($Bytes, 3, $Bytes.Length - 3) }
    if ($Kind -eq 'bytes') { return $script:SwishLatin1.GetString($Bytes) }
    throw (New-SwishFailure -Message ('unknown text kind "' + $Kind + '"'))
}

function ConvertTo-SwishFileBytes {
    # The bytes of a settings file: 'utf16le' / 'utf16be' / 'utf8bom' write their byte-order mark first;
    # 'utf8bom' and 'bytes' turn every character back into the one byte it was read from.
    param([AllowEmptyString()][string]$Text = '', [string]$Kind = 'bytes')
    $mark = New-Object byte[] 0
    $body = $null
    if ($Kind -eq 'utf16le') { $mark = [byte[]](0xFF, 0xFE); $body = (New-Object System.Text.UnicodeEncoding -ArgumentList $false, $false).GetBytes($Text) }
    elseif ($Kind -eq 'utf16be') { $mark = [byte[]](0xFE, 0xFF); $body = (New-Object System.Text.UnicodeEncoding -ArgumentList $true, $false).GetBytes($Text) }
    elseif ($Kind -eq 'utf8bom' -or $Kind -eq 'bytes') {
        if ($Kind -eq 'utf8bom') { $mark = [byte[]](0xEF, 0xBB, 0xBF) }
        try { $body = $script:SwishLatin1.GetBytes($Text) }
        catch { throw (New-SwishFailure -Message 'the text holds a character that cannot be written to this file byte for byte') }
    }
    else { throw (New-SwishFailure -Message ('unknown text kind "' + $Kind + '"')) }
    $all = New-Object byte[] ($mark.Length + $body.Length)
    if ($mark.Length -gt 0) { [System.Array]::Copy($mark, 0, $all, 0, $mark.Length) }
    if ($body.Length -gt 0) { [System.Array]::Copy($body, 0, $all, $mark.Length, $body.Length) }
    return , $all
}

function Read-SwishTextFile {
    # Byte-exact reading: @{ Text; Kind; Eol; Bytes }.
    #   Kind  'utf16le' / 'utf16be' (byte-order mark FF FE / FE FF), 'utf8bom' (EF BB BF), else 'bytes'.
    #         For 'utf8bom' and 'bytes' the text is the bytes read as ISO-8859-1, so UTF-8 and ANSI files
    #         both come back unchanged (non-ASCII characters look odd in Text; never show them).
    #   Eol   the line ending for added lines: CRLF when the file has any CRLF, else LF; an empty file: CRLF.
    param([string]$Path)
    $bytes = Read-SwishBytes -Path $Path
    $kind = 'bytes'
    $n = $bytes.Length
    if ($n -ge 2 -and $bytes[0] -eq 0xFF -and $bytes[1] -eq 0xFE) { $kind = 'utf16le' }
    elseif ($n -ge 2 -and $bytes[0] -eq 0xFE -and $bytes[1] -eq 0xFF) { $kind = 'utf16be' }
    elseif ($n -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) { $kind = 'utf8bom' }
    $text = ConvertFrom-SwishFileBytes -Bytes $bytes -Kind $kind
    $eol = "`n"
    if ($text.Length -eq 0) { $eol = "`r`n" }
    elseif ($text.Contains("`r`n")) { $eol = "`r`n" }
    return @{ Text = $text; Kind = $kind; Eol = $eol; Bytes = $bytes }
}

function Split-SwishTextLines {
    # The lines of a text, each with its own ending: @{ Text; End } ('' for a last line without one).
    # Joining Text + End of every line gives the text back exactly.
    param([AllowEmptyString()][string]$Text = '')
    $position = 0
    $length = $Text.Length
    while ($position -lt $length) {
        $newline = $Text.IndexOf([char]10, $position)
        if ($newline -lt 0) {
            @{ Text = $Text.Substring($position); End = '' }
            break
        }
        $stop = $newline
        $end = "`n"
        if ($newline -gt $position -and $Text[$newline - 1] -eq [char]13) { $stop = $newline - 1; $end = "`r`n" }
        @{ Text = $Text.Substring($position, $stop - $position); End = $end }
        $position = $newline + 1
    }
}

function ConvertFrom-SwishEnvValue {
    # The value of a KEY=value line, given the text after the first '=' (spec 6.3): when it does not start
    # with a quote an inline comment (white space, then #) is cut; trimmed; one pair of matching quotes removed.
    # A value that starts with a quote which is closed later on the line is the text between the two quotes, and
    # the rest of the line is ignored - as node --env-file and dotenv read  PORT="30011"   # the port  (PMO-1).
    param([AllowEmptyString()][string]$Raw = '')
    $value = $Raw
    $lead = $value.TrimStart($script:SwishWhitespace)
    $quoted = $false
    if ($lead.Length -gt 0) {
        $first = [int]$lead[0]
        if ($first -eq 34 -or $first -eq 39) {
            $quoted = $true
            $close = $lead.IndexOf($lead[0], 1)
            if ($close -gt 0) { return $lead.Substring(1, $close - 1) }
        }
    }
    if (-not $quoted) { $value = $script:SwishInlineCommentRegex.Replace($value, '') }
    $value = $value.Trim($script:SwishWhitespace)
    if ($value.Length -ge 2) {
        $head = [int]$value[0]
        $tail = [int]$value[$value.Length - 1]
        if (($head -eq 34 -or $head -eq 39) -and $head -eq $tail) { $value = $value.Substring(1, $value.Length - 2) }
    }
    return $value
}

function Split-SwishEnvLine {
    # One line of a settings file: @{ Kind; Key; Value; Raw }.
    #   Kind  'blank', 'comment' (first character #), 'kv' (an ACTIVE KEY=value line, "export " allowed), 'other'.
    #   Key / Value are '' unless Kind is 'kv'. Key names are case-sensitive. Raw is the line as given.
    param([AllowNull()][AllowEmptyString()][string]$Line = '')
    $raw = [string]$Line
    $result = @{ Kind = 'other'; Key = ''; Value = ''; Raw = $raw }
    $trimmed = $raw.Trim($script:SwishWhitespace)
    if ($trimmed.Length -eq 0) { $result.Kind = 'blank'; return $result }
    if ([int]$trimmed[0] -eq 35) { $result.Kind = 'comment'; return $result }
    $match = $script:SwishEnvLineRegex.Match($raw)
    if (-not $match.Success) { return $result }
    $result.Kind = 'kv'
    $result.Key = $match.Groups[1].Value
    $result.Value = ConvertFrom-SwishEnvValue -Raw $match.Groups[2].Value
    return $result
}

function ConvertFrom-SwishRawText {
    # A value read from a 'bytes' / 'utf8bom' file as real text: UTF-8 when the bytes are valid UTF-8, else ANSI.
    param([AllowEmptyString()][string]$Text = '', [string]$Kind = 'bytes')
    if ($Kind -ne 'bytes' -and $Kind -ne 'utf8bom') { return $Text }
    $plain = $true
    foreach ($ch in $Text.ToCharArray()) { if ([int]$ch -gt 127) { $plain = $false; break } }
    if ($plain) { return $Text }
    try {
        $bytes = $script:SwishLatin1.GetBytes($Text)
        try { return (New-Object System.Text.UTF8Encoding -ArgumentList $false, $true).GetString($bytes) }
        catch { return [System.Text.Encoding]::Default.GetString($bytes) }
    } catch { return $Text }
}

function Get-SwishEnvValue {
    # The value of KEY in a settings file, or $null when the file or an active line of that key is missing.
    # The LAST active line wins (as dotenv and node --env-file read it). Never print the value of a secret key.
    param([string]$Path, [string]$Key)
    if ([string]::IsNullOrEmpty($Path) -or [string]::IsNullOrEmpty($Key)) { return $null }
    if (-not [System.IO.File]::Exists($Path)) { return $null }
    $file = Read-SwishTextFile -Path $Path
    $found = $null
    $number = 0
    foreach ($line in @(Split-SwishTextLines -Text $file.Text)) {
        $number++
        $parts = Split-SwishEnvLine -Line $line.Text
        if ($parts.Kind -eq 'kv' -and [string]::Equals([string]$parts.Key, $Key, [System.StringComparison]::Ordinal)) { $found = $parts.Value }
        elseif (Test-SwishNearKeyLine -Line ([string]$line.Text) -Key $Key) {
            # some apps read this line as KEY=..., this library cannot read it the same way: never guess
            throw (New-SwishFailure -Message ('line ' + $number + ' of ' + $Path + ' is a ' + $Key + ' line with unusual characters (a no-break space, a byte-order mark or the form "KEY: value") before the name or the "=" - write it as a plain ' + $Key + '=value line'))
        }
    }
    if ($null -eq $found) { return $null }
    return (ConvertFrom-SwishRawText -Text $found -Kind $file.Kind)
}

function Get-SwishEnvCaseValues {
    # Every spelling (letter case) of KEY that has an active line in a settings file: a table spelling -> the value
    # of its LAST active line (as real text), compared ordinally. Empty when the file does not exist.
    param([string]$Path, [string]$Key)
    $map = New-Object System.Collections.Hashtable ([System.StringComparer]::Ordinal)
    if ([string]::IsNullOrEmpty($Path) -or -not [System.IO.File]::Exists($Path)) { return $map }
    $file = Read-SwishTextFile -Path $Path
    foreach ($line in @(Split-SwishTextLines -Text $file.Text)) {
        $parts = Split-SwishEnvLine -Line $line.Text
        if ($parts.Kind -eq 'kv' -and [string]::Equals([string]$parts.Key, $Key, [System.StringComparison]::OrdinalIgnoreCase)) {
            $map[[string]$parts.Key] = ConvertFrom-SwishRawText -Text $parts.Value -Kind $file.Kind
        }
    }
    return $map
}

function Test-SwishCaseConflict {
    # ADD-D4-CASE: True when the values of a table spelling -> value (Get-SwishEnvCaseValues) are not all the same.
    # The hub process keeps only ONE of the spellings (Windows environment names ignore case), so the apps could get
    # another secret than the one the hub uses.
    param($Map)
    $first = $null
    foreach ($k in @($Map.Keys)) {
        $v = $Map[$k]
        if ($null -eq $v) { continue }
        if ($null -eq $first) { $first = [string]$v; continue }
        if (-not [string]::Equals($first, [string]$v, [System.StringComparison]::Ordinal)) { return $true }
    }
    return $false
}

# ---------------------------------------------------------------------------------------------------------------------
#  The sign-on secret (spec 6.1) and the sign-on settings writer (spec 6.2 - 6.3)
# ---------------------------------------------------------------------------------------------------------------------

function Get-SwishSecret {
    # The sign-on secret of the current app (spec addendum D4). No secret ever travels in an environment variable
    # or on a command line. Looked for in this order:
    #   1. the environment variable SWISH_SSO_SECRET_<CODE> - ONLY when SWISH_TEST_MODE is 1 (the test suite);
    #      outside test mode it is ignored;
    #   2. SWISH_RELEASE_HUB_ENV is set and names a file that exists (the hub .env of the release): the EFFECTIVE
    #      value of SSO_SECRET_<CODE> after the hub's own merge (spec section 12, Get-SwishMergedEnvValue) over
    #      <HubDir>\.env, the release file and <HubDir>\.env.release-base - the value the hub will have after its
    #      own deploy (none = the secret is missing; step 3 is not tried). When that file does not exist, step 3
    #      applies (with a NOTE);
    #   3. the line SSO_SECRET_<CODE>= in <HubDir>\.env (a standalone run: what the running hub uses).
    # It must be 32 or more of A-Z a-z 0-9 _ . -   Missing or invalid: a clean NOT_DEPLOYED failure that names
    # where it was looked for, never the value. The value is never printed, never put on a command line and
    # only written into the app's settings file(s).
    $run = Get-SwishRun
    if (-not [string]::IsNullOrEmpty($script:SwishSecretValue)) { return $script:SwishSecretValue }
    $code = [string]$run.Code
    $envName = 'SWISH_SSO_SECRET_' + $code
    $hubEnv = [System.IO.Path]::Combine([string]$run.HubDir, '.env')
    $hubKey = 'SSO_SECRET_' + $code
    $value = $null
    $source = ''
    $decided = $false
    $looked = @()

    # 1. The test suite only.
    if (Test-SwishTestMode) {
        $looked += ('the environment variable ' + $envName + ' (test mode)')
        $fromEnv = [System.Environment]::GetEnvironmentVariable($envName)
        if (-not [string]::IsNullOrEmpty($fromEnv)) { $value = $fromEnv; $source = 'the environment variable ' + $envName; $decided = $true }
    }

    # 2. The hub settings of the release, merged as the hub's own deploy will merge them (spec addendum D4).
    $releaseMissing = ''
    $releaseEnv = [string][System.Environment]::GetEnvironmentVariable('SWISH_RELEASE_HUB_ENV')
    if (-not $decided -and $releaseEnv.Trim() -ne '') {
        $releaseText = $releaseEnv.Trim()
        try { $releaseEnv = ConvertTo-SwishFullPath $releaseText }
        catch { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ('SWISH_RELEASE_HUB_ENV is not a valid path ("' + $releaseText + '"). Nothing was changed.')) }
        if (-not [System.IO.File]::Exists($releaseEnv)) {
            $releaseMissing = $releaseEnv
            $looked += ('the hub settings of this release (' + $releaseEnv + ' - that file does not exist)')
        } else {
            $base = [System.IO.Path]::Combine([string]$run.HubDir, '.env.release-base')
            $answer = $null
            $spellings = New-Object System.Collections.Hashtable ([System.StringComparer]::Ordinal)
            try {
                $mergeFiles = Read-SwishEnvMergeFiles -Server $hubEnv -Release $releaseEnv -Base $base
                $answer = Get-SwishMergedEnvValue -Files $mergeFiles -Key $hubKey
                foreach ($table in @($mergeFiles.Server.Values, $mergeFiles.Release.Values)) {
                    foreach ($name in @($table.Keys)) {
                        if ([string]::Equals([string]$name, $hubKey, [System.StringComparison]::OrdinalIgnoreCase) -and -not $spellings.ContainsKey([string]$name)) {
                            $spellings[[string]$name] = Get-SwishMergedEnvValue -Files $mergeFiles -Key ([string]$name)
                        }
                    }
                }
            }
            catch { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ('the sign-on secret of ' + $run.Name + ' could not be read from the hub settings of this release (' + (Get-SwishErrorInfo $_).Message + '). Nothing was changed.')) }
            if (Test-SwishCaseConflict $spellings) {
                throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ($hubKey + ' appears in the hub settings of this release (' + $releaseEnv + ', merged with ' + $hubEnv + ') in two letter cases with different values - the hub uses only one of them. Keep one line. Nothing was changed.'))
            }
            $looked += ('the line ' + $hubKey + '= of the hub settings of this release (' + $releaseEnv + ', merged with ' + $hubEnv + ')')
            $source = 'the hub settings of this release (' + $releaseEnv + ')'
            $value = [string]$answer
            $decided = $true
        }
    }

    # 3. The hub's own settings file.
    if (-not $decided) {
        $looked += ('the line ' + $hubKey + '= of ' + $hubEnv)
        $source = 'the line ' + $hubKey + '= in ' + $hubEnv
        $spellings = $null
        try { $value = Get-SwishEnvValue -Path $hubEnv -Key $hubKey; $spellings = Get-SwishEnvCaseValues -Path $hubEnv -Key $hubKey }
        catch { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ('the sign-on secret of ' + $run.Name + ' could not be read from ' + $hubEnv + ' (' + (Get-SwishErrorInfo $_).Message + '). Nothing was changed.')) }
        if (Test-SwishCaseConflict $spellings) {
            throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ($hubKey + ' appears in ' + $hubEnv + ' in two letter cases with different values - the hub uses only one of them. Keep one line. Nothing was changed.'))
        }
        if ([string]::IsNullOrEmpty($value) -and -not [System.IO.File]::Exists($hubEnv)) { $looked[$looked.Count - 1] = $looked[$looked.Count - 1] + ' (that file does not exist)' }
    }
    if ([string]::IsNullOrEmpty($value)) {
        throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ('the sign-on secret of ' + $run.Name + ' was not found. It was looked for in ' + ($looked -join ' and in ') + '. Nothing was changed.'))
    }
    if ($value -cnotmatch '^[A-Za-z0-9_.\-]{32,}\z') {
        Register-SwishSecretText $value
        throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ('the sign-on secret of ' + $run.Name + ' found in ' + $source + ' is not valid (' + $value.Length + ' characters; it must be 32 or more letters, digits, _ . -). Nothing was changed.'))
    }
    Register-SwishSecretText $value
    if ($releaseMissing -ne '') { Add-SwishNote ('SWISH_RELEASE_HUB_ENV names ' + $releaseMissing + ', which does not exist: the sign-on secret was read from ' + $hubEnv + ' (the settings of the running hub).') }
    $script:SwishSecretValue = $value
    return $value
}

function Test-SwishPlaceholder {
    # Empty or a template placeholder: the line is there but was never filled in.
    param([string]$Key, [AllowEmptyString()][string]$Value = '')
    if ($Value.Length -eq 0) { return $true }
    if ($Value.IndexOf([char]60) -ge 0 -or $Value.IndexOf([char]62) -ge 0) { return $true }
    if ([string]::Equals($Key, $script:SwishSecretKey, [System.StringComparison]::Ordinal) -and $Value.Length -lt 32) { return $true }
    return $false
}

function Test-SwishKeyLine {
    # True when a line is an ACTIVE line of the key in ANY letter case (spec addendum D11):
    # ^[ \t]*(export[ \t]+)?KEY[ \t]*=   (Windows environment names ignore case, so some loaders do too).
    # Also a line some loader of the apps reads as one while this library does not (Test-SwishNearKeyLine).
    param([AllowEmptyString()][string]$Line = '', [string]$Key)
    $parts = Split-SwishEnvLine -Line $Line
    if ($parts.Kind -eq 'kv') { return [string]::Equals([string]$parts.Key, $Key, [System.StringComparison]::OrdinalIgnoreCase) }
    return (Test-SwishNearKeyLine -Line $Line -Key $Key)
}

function Test-SwishNearKeyLine {
    # ENV-2 / ENV-6: True for a line of the key (any letter case) that is not an active line by spec 6.3 but that
    # a loader of the apps reads as one: JavaScript white space (a no-break space, a byte-order mark, a vertical
    # tab, ...) before the name or the "=", or "KEY: value" (dotenv). Such a line is commented out by the writer.
    param([AllowEmptyString()][string]$Line = '', [string]$Key)
    $parts = Split-SwishEnvLine -Line $Line
    if ($parts.Kind -ne 'other') { return $false }
    $match = $script:SwishNearLineRegex.Match($Line)
    return ($match.Success -and [string]::Equals($match.Groups[1].Value, $Key, [System.StringComparison]::OrdinalIgnoreCase))
}

function Test-SwishPlainLine {
    # True when a line is KEY=value in its PLAIN form (spec addendum D11): the key in exactly this letter case,
    # no "export", and the raw text after the first "=", trimmed of spaces and tabs, is exactly the value - no
    # quotes, no inline comment. Only such a line is read the same way by every settings loader of the apps.
    param([AllowEmptyString()][string]$Line = '', [string]$Key, [AllowEmptyString()][string]$Value = '')
    $match = $script:SwishPlainLineRegex.Match($Line)
    if (-not $match.Success) { return $false }
    if (-not [string]::Equals($match.Groups[1].Value, $Key, [System.StringComparison]::Ordinal)) { return $false }
    return [string]::Equals($match.Groups[2].Value.Trim([char[]]@([char]32, [char]9)), $Value, [System.StringComparison]::Ordinal)
}

function Update-SwishEnvText {
    # The pure part of the settings writer: the new text of a settings file that must hold KEY=value for every
    # pair. Returns @{ Text; Changed; Added; Filled; Replaced; Normalized; Duplicates } (lists of key names).
    # A key's ACTIVE lines are found without regard to letter case (spec addendum D11).
    #   no active line            -> appended at the end (after one comment line, once per file)
    #   the PLAIN line KEY=wanted -> the line is left alone
    #   empty / placeholder       -> that line is rewritten as KEY=value in place
    #   any other line            -> the old line becomes a comment, KEY=value goes on the next line:
    #                                a different real value (Replaced), or the right value in a form not every
    #                                loader reads the same way - quotes, an inline comment, "export", another
    #                                letter case (Normalized)
    #   several active lines      -> every one of them is handled by the rules above
    #   -BomFirst  the file is UTF-8 with a byte-order mark: node --env-file reads its first line with the mark in
    #              the name, so a key line there is never left as it is (ENV-4)
    param([AllowEmptyString()][string]$Text = '', [string]$Eol = "`r`n", [string[]]$Keys = @(), [string[]]$Values = @(), [string]$Stamp = '', [bool]$BomFirst = $false)
    $lines = New-Object System.Collections.ArrayList
    foreach ($line in @(Split-SwishTextLines -Text $Text)) { [void]$lines.Add($line) }
    $added = @()
    $filled = @()
    $replaced = @()
    $normalized = @()
    $duplicates = @()
    for ($k = 0; $k -lt $Keys.Length; $k++) {
        $key = $Keys[$k]
        $want = $Values[$k]
        $active = @()
        for ($i = 0; $i -lt $lines.Count; $i++) {
            if (Test-SwishKeyLine -Line ([string]$lines[$i].Text) -Key $key) { $active += $i }
        }
        if ($active.Count -eq 0) { $added += $key; continue }
        if ($active.Count -gt 1) { $duplicates += $key }
        # From the last line to the first, so a line put in below does not move the lines still to do.
        for ($j = $active.Count - 1; $j -ge 0; $j--) {
            $index = $active[$j]
            $line = $lines[$index]
            $first = ($BomFirst -and $index -eq 0)
            if (-not $first -and (Test-SwishPlainLine -Line ([string]$line.Text) -Key $key -Value $want)) { continue }
            $parts = Split-SwishEnvLine -Line $line.Text
            $current = [string]$parts.Value
            if ($parts.Kind -eq 'kv' -and -not $first -and (Test-SwishPlaceholder -Key $key -Value $current)) {
                $line.Text = $key + '=' + $want
                if ($filled -notcontains $key) { $filled += $key }
            } else {
                $oldEnd = $line.End
                $line.Text = '# ' + $line.Text + '   # replaced by the SWiSH World deploy ' + $Stamp
                if ($oldEnd -eq '') { $line.End = $Eol }
                $lines.Insert($index + 1, @{ Text = ($key + '=' + $want); End = $oldEnd })
                if ($parts.Kind -eq 'kv' -and [string]::Equals($current, $want, [System.StringComparison]::Ordinal)) { if ($normalized -notcontains $key) { $normalized += $key } }
                elseif ($replaced -notcontains $key) { $replaced += $key }
            }
        }
    }
    $sb = New-Object System.Text.StringBuilder
    foreach ($line in $lines) { [void]$sb.Append([string]$line.Text); [void]$sb.Append([string]$line.End) }
    $newText = $sb.ToString()
    if ($added.Count -gt 0) {
        # First make sure the file ends with a line ending; then one comment line, then the missing keys.
        $tail = New-Object System.Text.StringBuilder
        if ($newText.Length -gt 0 -and [int]$newText[$newText.Length - 1] -ne 10) { [void]$tail.Append($Eol) }
        [void]$tail.Append($script:SwishSettingsComment); [void]$tail.Append($Eol)
        for ($k = 0; $k -lt $Keys.Length; $k++) {
            if ($added -contains $Keys[$k]) { [void]$tail.Append($Keys[$k] + '=' + $Values[$k]); [void]$tail.Append($Eol) }
        }
        $newText = $newText + $tail.ToString()
    }
    return @{
        Text = $newText; Changed = (-not [string]::Equals($newText, $Text, [System.StringComparison]::Ordinal))
        Added = $added; Filled = $filled; Replaced = $replaced; Normalized = $normalized; Duplicates = $duplicates
    }
}

function Test-SwishSettingsText {
    # True when each key has at least one active line and EVERY active line of it (any letter case) is the plain
    # line KEY=<wanted value> (spec addendum D11).
    # -BomFirst: a UTF-8 file with a byte-order mark, whose first line must not be a key line (Update-SwishEnvText).
    param([AllowEmptyString()][string]$Text = '', [string[]]$Keys = @(), [string[]]$Values = @(), [bool]$BomFirst = $false)
    $lines = @(Split-SwishTextLines -Text $Text)
    for ($k = 0; $k -lt $Keys.Length; $k++) {
        $seen = 0
        for ($i = 0; $i -lt $lines.Count; $i++) {
            $line = $lines[$i]
            if (Test-SwishKeyLine -Line ([string]$line.Text) -Key $Keys[$k]) {
                if ($BomFirst -and $i -eq 0) { return $false }
                if (-not (Test-SwishPlainLine -Line ([string]$line.Text) -Key $Keys[$k] -Value $Values[$k])) { return $false }
                $seen++
            }
        }
        if ($seen -eq 0) { return $false }
    }
    return $true
}

function Resolve-SwishSettingsPath {
    # A settings file path: absolute as given, a relative one is taken from the app folder.
    param([string]$Path)
    $p = ([string]$Path).Trim().Trim([char]34)
    if ($p -eq '') { return '' }
    if (-not [System.IO.Path]::IsPathRooted($p)) { $p = [System.IO.Path]::Combine([string](Get-SwishRun).Root, $p) }
    return (ConvertTo-SwishFullPath $p)
}

function Set-SwishSsoSettings {
    # Makes sure each chosen settings file has TASK_HUB_SSO_SECRET=<secret> and TASK_HUB_SOURCE_CODE=<CODE>.
    #   -Files       files that must exist (a missing one fails BEFORE any file is changed)
    #   -IfExists    files that get the lines only when they exist
    #   -PickFirst   candidates: the first that exists AND has an ACTIVE (not commented) line matching
    #                -PickPattern (a regular expression, case-sensitive); none -> failure, nothing changed
    # Returns $true when a file was changed. Lines are never removed: an old different value stays as a comment.
    param([string[]]$Files = @(), [string[]]$IfExists = @(), [string[]]$PickFirst = @(), [string]$PickPattern = '')
    Assert-SwishMayChange -Command 'Set-SwishSsoSettings'
    $run = Get-SwishRun
    $secret = Get-SwishSecret
    $code = [string]$run.Code
    $keys = @($script:SwishSecretKey, $script:SwishCodeKey)
    $values = @($secret, $code)

    # 1. Which files (nothing is written in this part).
    $targets = @()
    $missing = @()
    foreach ($item in @($Files)) {
        $path = Resolve-SwishSettingsPath $item
        if ($path -eq '') { continue }
        if ([System.IO.File]::Exists($path)) { $targets += $path } else { $missing += $path }
    }
    if ($missing.Count -gt 0) {
        throw (New-SwishFailure -Message ('the settings file ' + ($missing -join ', ') + ' does not exist. The app is not installed in this folder, or it reads another settings file. No settings file was changed.'))
    }
    foreach ($item in @($IfExists)) {
        $path = Resolve-SwishSettingsPath $item
        if ($path -eq '') { continue }
        if ([System.IO.File]::Exists($path)) { $targets += $path } else { Write-SwishLine ('   (no ' + $path + ' - nothing to add there)') }
    }
    $candidates = @()
    foreach ($item in @($PickFirst)) { $path = Resolve-SwishSettingsPath $item; if ($path -ne '') { $candidates += $path } }
    if ($candidates.Count -gt 0) {
        if ([string]::IsNullOrEmpty($PickPattern)) { throw (New-SwishFailure -Message 'Set-SwishSsoSettings: -PickFirst needs -PickPattern (an error in the recipe). No settings file was changed.') }
        $pattern = $null
        try { $pattern = New-Object System.Text.RegularExpressions.Regex -ArgumentList $PickPattern, ([System.Text.RegularExpressions.RegexOptions]::CultureInvariant) }
        catch { throw (New-SwishFailure -Message 'Set-SwishSsoSettings: -PickPattern is not a valid pattern (an error in the recipe). No settings file was changed.') }
        $picked = ''
        foreach ($path in $candidates) {
            if (-not [System.IO.File]::Exists($path)) { continue }
            $probe = Read-SwishTextFile -Path $path
            foreach ($line in @(Split-SwishTextLines -Text $probe.Text)) {
                $parts = Split-SwishEnvLine -Line $line.Text
                if ($parts.Kind -eq 'kv' -and $pattern.IsMatch($line.Text)) { $picked = $path; break }
            }
            if ($picked -ne '') { break }
        }
        if ($picked -eq '') {
            throw (New-SwishFailure -Message ('none of these settings files has an active line matching "' + $PickPattern + '": ' + ($candidates -join ', ') + '. The app''s settings file is missing on this server. No settings file was changed.'))
        }
        $targets += $picked
    }
    $unique = @()
    foreach ($path in $targets) {
        $known = $false
        foreach ($have in $unique) { if ([string]::Equals($have, $path, [System.StringComparison]::OrdinalIgnoreCase)) { $known = $true; break } }
        if (-not $known) { $unique += $path }
    }
    if ($unique.Count -eq 0) { throw (New-SwishFailure -Message 'no settings file was named or found for the sign-on lines. No settings file was changed.') }

    # 2. Work out the new content of every file (still nothing written).
    $stamp = Format-SwishStamp -When (Get-Date) -Format 'yyyy-MM-dd'
    $plans = @()
    foreach ($path in $unique) {
        $file = $null
        try { $file = Read-SwishTextFile -Path $path }
        catch { throw (New-SwishFailure -Message ('the settings file ' + $path + ' could not be read (' + (Get-SwishErrorInfo $_).Message + '). No settings file was changed.')) }
        $bom = ([string]$file.Kind -eq 'utf8bom')
        $update = Update-SwishEnvText -Text $file.Text -Eol $file.Eol -Keys $keys -Values $values -Stamp $stamp -BomFirst $bom
        $bytes = $null
        if ($update.Changed) {
            if (-not (Test-SwishSettingsText -Text $update.Text -Keys $keys -Values $values -BomFirst $bom)) {
                throw (New-SwishFailure -Message ('internal error: the new content of ' + $path + ' does not hold the sign-on lines. No settings file was changed.'))
            }
            $bytes = ConvertTo-SwishFileBytes -Text $update.Text -Kind $file.Kind
        }
        $plans += @{ Path = $path; Update = $update; Bytes = $bytes; Kind = $file.Kind }
    }

    # 3. Write the files that need it.
    $anyChanged = $false
    $handled = @()
    foreach ($plan in $plans) {
        $path = [string]$plan.Path
        $update = $plan.Update
        $handled += $path
        if (-not $update.Changed) {
            Write-SwishLine ('   OK - ' + $path + ' already has both sign-on lines.')
        } else {
            # A change is on its way: the service must be (re)started after it (set before the write, so a
            # failed write is covered as well).
            Set-SwishChanged
            $run.SettingsChanged = $true
            Write-SwishFileInPlace -Path $path -Bytes ([byte[]]$plan.Bytes)
            $check = Read-SwishTextFile -Path $path
            if (-not (Test-SwishSettingsText -Text $check.Text -Keys $keys -Values $values -BomFirst ([string]$check.Kind -eq 'utf8bom'))) {
                throw (New-SwishFailure -Message ('the sign-on lines could not be read back from ' + $path))
            }
            $anyChanged = $true
            $did = @()
            if ($update.Added.Count -gt 0) { $did += ('added ' + ($update.Added -join ', ')) }
            if ($update.Filled.Count -gt 0) { $did += ('filled in ' + ($update.Filled -join ', ')) }
            if ($update.Replaced.Count -gt 0) { $did += ('replaced ' + ($update.Replaced -join ', ')) }
            if ($update.Normalized.Count -gt 0) { $did += ('rewrote ' + ($update.Normalized -join ', ') + ' as plain KEY=value lines') }
            $tail = ''
            if (($update.Added + $update.Filled + $update.Replaced + $update.Normalized) -contains $script:SwishSecretKey) { $tail = ' (secret: ' + $secret.Length + ' characters, not shown)' }
            Write-SwishLine ('   OK - ' + ($did -join ' and ') + ' in ' + $path + $tail + '.')
            foreach ($key in $update.Replaced) {
                Add-SwishNote ($key + ' in ' + $path + ' had a different value. The old line was kept as a comment and the value of this release was written.')
            }
            foreach ($key in $update.Normalized) {
                Add-SwishNote ($key + ' in ' + $path + ' had the right value, but not as a plain ' + $key + '=value line (quotes, an inline comment, "export" or another letter case - not every app reads that the same way). The old line was kept as a comment and the plain line was written.')
            }
        }
        foreach ($key in $update.Duplicates) {
            Add-SwishNote ($path + ' has more than one ' + $key + ' line; every one of them now holds the same value.')
        }
    }
    $all = @($run.SettingsFiles)
    foreach ($path in $handled) { if ($all -notcontains $path) { $all += $path } }
    $run.SettingsFiles = $all
    return $anyChanged
}

# ---------------------------------------------------------------------------------------------------------------------
#  Processes: live output (Invoke-SwishNative), captured output (Invoke-SwishCapture), npm
# ---------------------------------------------------------------------------------------------------------------------

function Resolve-SwishTool {
    # The full path of a program found through PATH (npm, git, sc.exe, taskkill.exe, ...). Windows' own tools
    # fall back to System32. Only .exe / .cmd / .bat / .com count (PATH also holds scripts without extension).
    # The path is always resolved here and never left to CreateProcess, which looks in the current folder first.
    param([string]$Name)
    if ([string]::IsNullOrEmpty($Name)) { throw (New-SwishFailure -Message 'no program was named') }
    $key = $Name.ToLowerInvariant()
    if ($script:SwishToolCache.ContainsKey($key)) { return [string]$script:SwishToolCache[$key] }
    $found = ''
    $commands = @()
    try { $commands = @(Get-Command -Name $Name -CommandType Application -ErrorAction SilentlyContinue) } catch { $commands = @() }
    foreach ($command in $commands) {
        $path = ''
        try { $path = [string]$command.Path } catch { $path = '' }
        if ($path -eq '') { continue }
        $extension = [System.IO.Path]::GetExtension($path).ToLowerInvariant()
        if ($extension -eq '.exe' -or $extension -eq '.cmd' -or $extension -eq '.bat' -or $extension -eq '.com') { $found = $path; break }
    }
    if ($found -eq '' -and [System.IO.Path]::GetExtension($Name) -ieq '.exe') {
        $system = [System.IO.Path]::Combine([System.Environment]::GetFolderPath([System.Environment+SpecialFolder]::System), $Name)
        if ([System.IO.File]::Exists($system)) { $found = $system }
    }
    if ($found -eq '') { throw (New-SwishFailure -Message ($Name + ' was not found on this server (it is not in PATH)')) }
    $script:SwishToolCache[$key] = $found
    return $found
}

function Get-SwishCmdExe {
    # The full path of cmd.exe in System32 (never the one a PATH or the current folder would find).
    return [System.IO.Path]::Combine([System.Environment]::GetFolderPath([System.Environment+SpecialFolder]::System), 'cmd.exe')
}

function Format-SwishDuration {
    # A time limit in words: "1 minute", "20 minutes" for whole minutes, else "<n> seconds".
    param([int]$Seconds)
    if ($Seconds -ge 60 -and ($Seconds % 60) -eq 0) {
        $minutes = [int]($Seconds / 60)
        if ($minutes -eq 1) { return '1 minute' }
        return ([string]$minutes + ' minutes')
    }
    return ([string]$Seconds + ' seconds')
}

function Get-SwishDefaultFolder {
    # The working folder of a child started without one (spec addendum D5: every child gets an explicit one).
    # System32: it always exists and its name holds no character a program could stumble over - unlike the
    # folder the deploy was started in (for example "pk (1) & y's [2] %TEMP% !z^ ;=,").
    return [System.Environment]::GetFolderPath([System.Environment+SpecialFolder]::System)
}

function New-SwishStartInfo {
    # The start information both runners share: the program is resolved through PATH, a .cmd / .bat target
    # (npm) runs as  cmd.exe /d /s /c "<command line>", the child always gets an explicit working folder (the
    # one given, else Get-SwishDefaultFolder), and the sign-on secrets are taken out of the child's environment
    # (no child program needs them).
    param([string]$FilePath, [string]$Arguments = '', [string]$WorkingDirectory = '')
    $file = [string]$FilePath
    if ($file -eq '') { throw (New-SwishFailure -Message 'no program was named') }
    if ($file.IndexOf([char]92) -lt 0 -and $file.IndexOf([char]47) -lt 0 -and $file.IndexOf([char]58) -lt 0) { $file = Resolve-SwishTool -Name $file }
    $extension = [System.IO.Path]::GetExtension($file).ToLowerInvariant()
    $info = New-Object System.Diagnostics.ProcessStartInfo
    if ($extension -eq '.cmd' -or $extension -eq '.bat') {
        $inner = '"' + $file + '"'
        if ($Arguments -ne '') { $inner = $inner + ' ' + $Arguments }
        $info.FileName = Get-SwishCmdExe
        $info.Arguments = '/d /v:off /s /c "' + $inner + '"'
    } else {
        $info.FileName = $file
        $info.Arguments = $Arguments
    }
    $info.UseShellExecute = $false
    if ($WorkingDirectory -ne '') { $info.WorkingDirectory = $WorkingDirectory } else { $info.WorkingDirectory = Get-SwishDefaultFolder }
    $names = @($info.EnvironmentVariables.Keys)
    foreach ($name in $names) {
        if ([string]$name -like 'SWISH_SSO_SECRET_*') { $info.EnvironmentVariables.Remove([string]$name) }
    }
    return $info
}

function Stop-SwishProcessTree {
    # Ends a process and everything it started (taskkill.exe /T /F /PID). Never throws.
    param([int]$ProcessId, $Process = $null)
    if ($script:SwishKillDepth -eq 0) {
        $script:SwishKillDepth = 1
        try {
            $taskkill = Resolve-SwishTool -Name 'taskkill.exe'
            $null = Invoke-SwishCapture -FilePath $taskkill -Arguments ('/T /F /PID ' + $ProcessId) -TimeoutSec 30
        } catch { }
        $script:SwishKillDepth = 0
    }
    if ($null -ne $Process) {
        try { if (-not $Process.HasExited) { $Process.Kill() } } catch { }
    }
}

function ConvertFrom-SwishOutputBytes {
    # Text a program wrote: UTF-8 when the bytes are valid UTF-8 (git, node), else the console code page.
    param([byte[]]$Bytes)
    if ($null -eq $Bytes -or $Bytes.Length -eq 0) { return '' }
    $start = 0
    if ($Bytes.Length -ge 3 -and $Bytes[0] -eq 0xEF -and $Bytes[1] -eq 0xBB -and $Bytes[2] -eq 0xBF) { $start = 3 }
    try { return (New-Object System.Text.UTF8Encoding -ArgumentList $false, $true).GetString($Bytes, $start, $Bytes.Length - $start) } catch { }
    try { return [System.Text.Encoding]::GetEncoding([System.Globalization.CultureInfo]::CurrentCulture.TextInfo.OEMCodePage).GetString($Bytes) } catch { }
    return $script:SwishLatin1.GetString($Bytes)
}

function Invoke-SwishNative {
    # Runs a program with LIVE output: no stream is redirected, the child writes straight to this process's
    # standard output / error (console, pipe or file) and so keeps its place between the lines printed here.
    #   -TimeoutSec       0 = no limit. On a time-out the whole process tree is ended and the call fails.
    #   -AllowExitCodes   exit codes besides 0 that are not a failure
    # Returns the exit code. Any other exit code - negative ones included - is a clean failure that names the
    # command and the code.
    param([string]$FilePath, [string]$Arguments = '', [string]$WorkingDirectory = '', [int]$TimeoutSec = 1200,
          [int[]]$AllowExitCodes = @(), [string]$Label = '')
    $script:SwishNativeExit = $null
    if ($Label -eq '') { $Label = ([System.IO.Path]::GetFileName([string]$FilePath) + ' ' + $Arguments).Trim() }
    if ($WorkingDirectory -ne '' -and -not [System.IO.Directory]::Exists($WorkingDirectory)) {
        throw (New-SwishFailure -Message ('the folder ' + $WorkingDirectory + ' does not exist (needed to run ' + $Label + ')'))
    }
    $info = New-SwishStartInfo -FilePath $FilePath -Arguments $Arguments -WorkingDirectory $WorkingDirectory
    $info.CreateNoWindow = $false
    # Whatever a recipe runs here may change the app: from now on a failure needs the roll-back.
    Set-SwishChanged
    try { [Console]::Out.Flush() } catch { }
    try { [Console]::Error.Flush() } catch { }
    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $info
    try { [void]$process.Start() }
    catch {
        $why = (Get-SwishErrorInfo $_).Message
        try { $process.Dispose() } catch { }
        throw (New-SwishFailure -Message ('could not start ' + $Label + ' (' + $why + ')'))
    }
    $code = 0
    try {
        $finished = $false
        if ($TimeoutSec -gt 0) {
            # WaitForExit takes milliseconds as an int: wait in slices, so a long limit cannot overflow.
            $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSec)
            while (-not $finished) {
                $left = ($deadline - [DateTime]::UtcNow).TotalMilliseconds
                if ($left -le 0) { break }
                $slice = [int][Math]::Max(1, [Math]::Min($left, 60000))
                $finished = [bool]$process.WaitForExit($slice)
            }
        } else {
            $process.WaitForExit()
            $finished = $true
        }
        if (-not $finished) {
            Stop-SwishProcessTree -ProcessId $process.Id -Process $process
            try { [void]$process.WaitForExit(10000) } catch { }
            throw (New-SwishFailure -Message ($Label + ' did not finish within ' + (Format-SwishDuration $TimeoutSec) + ' and was stopped'))
        }
        $code = [int]$process.ExitCode
        $script:SwishNativeExit = $code
    } finally {
        try { $process.Dispose() } catch { }
    }
    if ($code -ne 0 -and (@($AllowExitCodes) -notcontains $code)) {
        throw (New-SwishFailure -Message ($Label + ' failed with exit code ' + $code))
    }
    return $code
}

function Invoke-SwishCapture {
    # Runs a program and captures what it writes: @{ ExitCode; StdOut; StdErr; TimedOut }.
    # Both streams are read while the program runs (no deadlock on large output); standard input is closed.
    # Never throws on an exit code. On a time-out the process tree is ended and TimedOut is $true.
    #   -Environment   extra environment variables for the child ('' = set empty, $null = remove)
    # A program that cannot be started at all is a clean failure.
    param([string]$FilePath, [string]$Arguments = '', [string]$WorkingDirectory = '', [int]$TimeoutSec = 60,
          [hashtable]$Environment = $null)
    $result = @{ ExitCode = -1; StdOut = ''; StdErr = ''; TimedOut = $false }
    $label = [System.IO.Path]::GetFileName([string]$FilePath)
    $info = New-SwishStartInfo -FilePath $FilePath -Arguments $Arguments -WorkingDirectory $WorkingDirectory
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.RedirectStandardInput = $true
    if ($null -ne $Environment) {
        foreach ($name in @($Environment.Keys)) {
            $value = $Environment[$name]
            if ($null -eq $value) {
                if ($info.EnvironmentVariables.ContainsKey([string]$name)) { $info.EnvironmentVariables.Remove([string]$name) }
            } else { $info.EnvironmentVariables[[string]$name] = [string]$value }
        }
    }
    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $info
    try { [void]$process.Start() }
    catch {
        $why = (Get-SwishErrorInfo $_).Message
        try { $process.Dispose() } catch { }
        throw (New-SwishFailure -Message ('could not start ' + $label + ' (' + $why + ')'))
    }
    try {
        try { $process.StandardInput.Close() } catch { }
        $outStream = $process.StandardOutput.BaseStream
        $errStream = $process.StandardError.BaseStream
        $outBuffer = New-Object byte[] 8192
        $errBuffer = New-Object byte[] 8192
        $outData = New-Object System.IO.MemoryStream
        $errData = New-Object System.IO.MemoryStream
        $outRead = $outStream.BeginRead($outBuffer, 0, $outBuffer.Length, $null, $null)
        $errRead = $errStream.BeginRead($errBuffer, 0, $errBuffer.Length, $null, $null)
        $outOpen = $true
        $errOpen = $true
        $limited = ($TimeoutSec -gt 0)
        $deadline = [DateTime]::UtcNow.AddSeconds([Math]::Max(0, $TimeoutSec))
        $exitedAt = $null
        while ($outOpen -or $errOpen) {
            $moved = $false
            if ($outOpen -and $outRead.IsCompleted) {
                $count = 0
                try { $count = [int]$outStream.EndRead($outRead) } catch { $count = 0 }
                if ($count -gt 0) {
                    $outData.Write($outBuffer, 0, $count)
                    try { $outRead = $outStream.BeginRead($outBuffer, 0, $outBuffer.Length, $null, $null) } catch { $outOpen = $false }
                } else { $outOpen = $false }
                $moved = $true
            }
            if ($errOpen -and $errRead.IsCompleted) {
                $count = 0
                try { $count = [int]$errStream.EndRead($errRead) } catch { $count = 0 }
                if ($count -gt 0) {
                    $errData.Write($errBuffer, 0, $count)
                    try { $errRead = $errStream.BeginRead($errBuffer, 0, $errBuffer.Length, $null, $null) } catch { $errOpen = $false }
                } else { $errOpen = $false }
                $moved = $true
            }
            if ($moved) { continue }
            $now = [DateTime]::UtcNow
            if ($process.HasExited) {
                # The program has ended but a stream is still open: something it started holds the pipe.
                # Read on for 5 seconds at most, then go on without the rest.
                if ($null -eq $exitedAt) { $exitedAt = $now }
                elseif (($now - $exitedAt).TotalSeconds -ge 5) { break }
            } elseif ($limited -and -not $result.TimedOut -and $now -ge $deadline) {
                $result.TimedOut = $true
                Stop-SwishProcessTree -ProcessId $process.Id -Process $process
                try { [void]$process.WaitForExit(5000) } catch { }
            } elseif ($result.TimedOut -and ($now - $deadline).TotalSeconds -ge 20) {
                break      # it could not be ended: do not wait for ever
            }
            Start-Sleep -Milliseconds 15
        }
        if (-not $process.HasExited -and -not $result.TimedOut) {
            # Both streams are closed but the program still runs: wait for it within the time limit.
            $finished = $false
            while (-not $finished) {
                $slice = 60000
                if ($limited) {
                    $left = ($deadline - [DateTime]::UtcNow).TotalMilliseconds
                    if ($left -le 0) { break }
                    $slice = [int][Math]::Max(1, [Math]::Min($left, 60000))
                }
                $finished = [bool]$process.WaitForExit($slice)
            }
            if (-not $finished) {
                $result.TimedOut = $true
                Stop-SwishProcessTree -ProcessId $process.Id -Process $process
                try { [void]$process.WaitForExit(5000) } catch { }
            }
        }
        if ($process.HasExited) { $result.ExitCode = [int]$process.ExitCode }
        $result.StdOut = ConvertFrom-SwishOutputBytes -Bytes ($outData.ToArray())
        $result.StdErr = ConvertFrom-SwishOutputBytes -Bytes ($errData.ToArray())
    } finally {
        try { $process.Dispose() } catch { }
    }
    return $result
}

function Join-SwishRoot {
    # <app folder>\<relative path> as a full path. The path must stay inside the app folder.
    param([string]$Relative = '.')
    $run = Get-SwishRun
    $root = ([string]$run.Root).TrimEnd('\')
    $rel = ([string]$Relative).Trim().Replace('/', '\')
    if ($rel -eq '' -or $rel -eq '.') { return $root }
    if ([System.IO.Path]::IsPathRooted($rel)) { throw (New-SwishFailure -Message ('"' + $Relative + '" must be a path inside the app folder (an error in the recipe)')) }
    $full = ([System.IO.Path]::GetFullPath([System.IO.Path]::Combine($root, $rel))).TrimEnd('\')
    if ([string]::Equals($full, $root, [System.StringComparison]::OrdinalIgnoreCase)) { return $root }
    if (-not $full.StartsWith(($root + '\'), [System.StringComparison]::OrdinalIgnoreCase)) {
        throw (New-SwishFailure -Message ('"' + $Relative + '" must be a path inside the app folder (an error in the recipe)'))
    }
    return $full
}

function Test-SwishCrashExit {
    # True for the exit code of a program that CRASHED: a Windows exception status, a large negative number such
    # as -1073740791 = 0xC0000409 (a fast-fail of a worker process) or -1073741819 = 0xC0000005 - not an error
    # number of the program itself (npm's and node's own negative codes, such as -4048, lie between -1 and -65535).
    # Ctrl+C (0xC000013A = -1073741510) is no crash.
    param($Code)
    if (-not ($Code -is [int])) { return $false }
    if ($Code -gt -65536) { return $false }
    if ($Code -eq -1073741510) { return $false }
    return $true
}

function Format-SwishExitCode {
    # An exit code with its hexadecimal form: "-1073740791 = 0xC0000409".
    param([int]$Code)
    $hex = ([System.BitConverter]::ToUInt32([System.BitConverter]::GetBytes($Code), 0)).ToString('X8', $script:SwishInvariant)
    return ([string]$Code + ' = 0x' + $hex)
}

function Invoke-SwishNpm {
    # npm <arguments> in <app folder>\<Dir> with live output. Prints the command line first.
    # Any exit code that is not 0 (npm's negative ones included) or a time-out is a failure - except that a CRASH
    # (Test-SwishCrashExit, for example a Next.js build worker that fast-fails) is run once more, with a NOTE that
    # names the crash code; a second failure of any kind is the failure.
    param([string]$Dir = '.', [string]$Arguments = '', [double]$TimeoutMin = 20)
    Assert-SwishMayChange -Command 'Invoke-SwishNpm'
    $folder = Join-SwishRoot -Relative $Dir
    if (-not [System.IO.Directory]::Exists($folder)) { throw (New-SwishFailure -Message ('the folder ' + $folder + ' does not exist (needed for npm ' + $Arguments + ')')) }
    $npm = Resolve-SwishTool -Name 'npm'
    $seconds = [int][Math]::Ceiling($TimeoutMin * 60)
    if ($seconds -lt 1) { $seconds = 1 }
    for ($attempt = 1; $attempt -le 2; $attempt++) {
        Write-SwishLine ('   > npm ' + $Arguments + '   (in ' + $folder + ')')
        $script:SwishNativeExit = $null
        try {
            $null = Invoke-SwishNative -FilePath $npm -Arguments $Arguments -WorkingDirectory $folder -TimeoutSec $seconds -Label ('npm ' + $Arguments)
            return
        } catch {
            $code = $script:SwishNativeExit
            if ($attempt -ge 2 -or -not (Test-SwishCrashExit $code)) { throw }
            Add-SwishNote ('npm ' + $Arguments + ' crashed (exit code ' + (Format-SwishExitCode ([int]$code)) + ', a crash, not an error message of the build) and was run once more.')
        }
    }
}

# ---------------------------------------------------------------------------------------------------------------------
#  Windows services (spec section 7)
# ---------------------------------------------------------------------------------------------------------------------

function Invoke-SwishSc {
    # sc.exe <arguments>, captured: @{ ExitCode; StdOut; StdErr; TimedOut }. ("sc" alone is Set-Content in PowerShell.)
    param([string]$Arguments)
    $sc = Resolve-SwishTool -Name 'sc.exe'
    return (Invoke-SwishCapture -FilePath $sc -Arguments $Arguments -TimeoutSec 30)
}

function Get-SwishScMessage {
    # The reason sc.exe gave for a failure, as one line ('' when it gave none).
    param($Result)
    if ($null -eq $Result) { return '' }
    $lines = @()
    foreach ($part in (([string]$Result.StdOut + "`n" + [string]$Result.StdErr) -split "`r?`n")) {
        $text = $part.Trim()
        if ($text -ne '') { $lines += $text }
    }
    if ($lines.Count -eq 0) { return '' }
    $take = @($lines | Select-Object -First 2)
    return (ConvertTo-SwishOneLine ($take -join ' '))
}

function Get-SwishServiceState {
    # 'RUNNING' | 'STOPPED' | 'START_PENDING' | 'STOP_PENDING' | 'PAUSED' | 'MISSING' | 'UNKNOWN', read from
    # "sc.exe query". -Name defaults to the service of the running deploy.
    param([string]$Name = '')
    if ($Name -eq '' -and $null -ne $script:Swish) { $Name = [string]$script:Swish.Service }
    if ($Name -eq '') { return 'MISSING' }
    $result = $null
    try { $result = Invoke-SwishSc -Arguments ('query "' + $Name + '"') } catch { return 'UNKNOWN' }
    return (ConvertFrom-SwishScState -Result $result)
}

function ConvertFrom-SwishScState {
    # The state word of an answer of "sc.exe query" / "sc.exe queryex" (see Get-SwishServiceState).
    param($Result)
    if ($null -eq $Result -or $Result.TimedOut) { return 'UNKNOWN' }
    $text = [string]$Result.StdOut
    if ($Result.ExitCode -eq 1060 -or $text -match 'FAILED 1060') { return 'MISSING' }
    $number = -1
    $match = [regex]::Match($text, '(?m)^\s*STATE\s*:\s*([0-9]+)')
    if ($match.Success) { $number = [int]$match.Groups[1].Value }
    else {
        $match = [regex]::Match($text, ':\s*([1-7])\s+(STOPPED|START_PENDING|STOP_PENDING|RUNNING|CONTINUE_PENDING|PAUSE_PENDING|PAUSED)')
        if ($match.Success) { $number = [int]$match.Groups[1].Value }
    }
    if ($number -eq 1) { return 'STOPPED' }
    if ($number -eq 2) { return 'START_PENDING' }
    if ($number -eq 3) { return 'STOP_PENDING' }
    if ($number -eq 4) { return 'RUNNING' }
    if ($number -eq 7) { return 'PAUSED' }
    return 'UNKNOWN'
}

function Get-SwishServiceStateSure {
    # Get-SwishServiceState for a decision: an UNKNOWN answer (sc.exe did not answer in time, a garbled answer)
    # is asked again, up to 3 times, 1 s apart, before it counts.
    param([string]$Name = '')
    $state = Get-SwishServiceState -Name $Name
    for ($i = 0; $i -lt 3 -and $state -eq 'UNKNOWN'; $i++) {
        Start-Sleep -Seconds 1
        $state = Get-SwishServiceState -Name $Name
    }
    return $state
}

function Get-SwishServiceProcess {
    # The state of a service and the id of its process, read from "sc.exe queryex": @{ State; ProcessId }
    # (ProcessId 0 when Windows names none, for example while the service is stopped).
    param([string]$Name)
    $info = @{ State = 'UNKNOWN'; ProcessId = 0 }
    if ($Name -eq '') { $info.State = 'MISSING'; return $info }
    $result = $null
    try { $result = Invoke-SwishSc -Arguments ('queryex "' + $Name + '"') } catch { return $info }
    $info.State = ConvertFrom-SwishScState -Result $result
    $match = [regex]::Match([string]$result.StdOut, '(?m)^\s*PID\s*:\s*([0-9]+)\s*$')
    if ($match.Success) {
        $id = 0
        if ([int]::TryParse($match.Groups[1].Value, [ref]$id)) { $info.ProcessId = $id }
    }
    return $info
}

function New-SwishStartWatch {
    # The state of a wait for the app's first answer after a start (Test-SwishStartWatch).
    return @{ ProcessId = 0; Next = [DateTime]::MinValue; Problem = '' }
}

function Test-SwishStartWatch {
    # Called while a wait for the app's answer runs (after a start): about every 10 s (the first time at once) the
    # service is asked how it is. Returns '' while the service can still bring the app up; otherwise the failure,
    # at once - no need to wait out the time limit for an app that is not there any more:
    #   STOPPED, or PAUSED (NSSM waits before it starts an app that exited again): "the app stopped right after
    #   the start - see the service's error log"
    #   the process of the service changed (the one seen first is gone, Windows started the service again)
    #   the service does not exist any more
    # An answer that cannot be read (UNKNOWN) changes nothing. Never throws.
    param($Watch)
    try {
        $run = $script:Swish
        if (-not ($Watch -is [System.Collections.IDictionary]) -or -not ($run -is [System.Collections.IDictionary])) { return '' }
        $service = [string]$run.Service
        if ($service -eq '') { return '' }
        $now = [DateTime]::UtcNow
        if ($now -lt [DateTime]$Watch.Next) { return '' }
        $Watch.Next = $now.AddSeconds(10)
        $info = Get-SwishServiceProcess -Name $service
        $state = [string]$info.State
        $how = 'the app stopped right after the start - see the service''s error log'
        if (-not [bool]$run.StartedByRun) { $how = 'the app is not running - see the service''s error log' }
        if ($state -eq 'MISSING') { return ('the Windows service ' + $service + ' does not exist (any more)') }
        if ($state -eq 'STOPPED' -or $state -eq 'PAUSED') { return ($service + ' is ' + $state + ': ' + $how) }
        if ($state -eq 'RUNNING' -or $state -eq 'START_PENDING') {
            $id = [int]$info.ProcessId
            if ($id -gt 0) {
                if ([int]$Watch.ProcessId -eq 0) { $Watch.ProcessId = $id }
                elseif ($id -ne [int]$Watch.ProcessId) {
                    return ('the process of ' + $service + ' (' + $Watch.ProcessId + ') is gone and Windows started the service again as process ' + $id + ': ' + $how)
                }
            }
        }
        return ''
    } catch { return '' }
}

# The outage of this run (the result's outageSeconds): the seconds in which the app did not answer because of this
# run - from a stop of the service (or an orphan ended, or a crash seen after the app had answered) until the app
# answers again. Counted only when the app answered when this run began.

function Open-SwishOutage {
    # From now on the app does not answer because of this run (nothing changes when that is already counted).
    # Never throws.
    try {
        $run = $script:Swish
        if (-not ($run -is [System.Collections.IDictionary]) -or -not $run.Contains('OutageSince')) { return }
        if (-not [bool]$run.AnsweredAtStart) { return }
        if ($null -eq $run.OutageSince) { $run.OutageSince = [DateTime]::UtcNow }
    } catch { }
}

function Close-SwishOutage {
    # The app answers again: the time since Open-SwishOutage is added to the outage of this run. Never throws.
    try {
        $run = $script:Swish
        if (-not ($run -is [System.Collections.IDictionary]) -or -not $run.Contains('OutageSince')) { return }
        if ($null -eq $run.OutageSince) { return }
        $run.OutageTotal = [double]$run.OutageTotal + ([DateTime]::UtcNow - [DateTime]$run.OutageSince).TotalSeconds
        $run.OutageCount = [int]$run.OutageCount + 1
        $run.OutageSince = $null
    } catch { }
}

function Set-SwishOutageUnknown {
    # The service has to be started although this run did not stop it while the app was answering: it went down
    # by itself at a time nobody knows - the length of the outage is not known. Never throws.
    try {
        $run = $script:Swish
        if (-not ($run -is [System.Collections.IDictionary]) -or -not $run.Contains('OutageSince')) { return }
        if ([bool]$run.AnsweredAtStart -and $null -eq $run.OutageSince) { $run.OutageUnknown = $true }
    } catch { }
}

function Get-SwishOutageSeconds {
    # The result's outageSeconds: whole seconds the app did not answer because of this run (at least 1 when it
    # was made unavailable at all); 0 = it was never made unavailable (the service was not stopped or started, or
    # the app did not answer when this run began either); $null = not known (it went down by itself at a time
    # nobody knows, it does not answer again, or the run ended DOWN).
    $run = $script:Swish
    try {
        if (-not ($run -is [System.Collections.IDictionary]) -or -not $run.Contains('OutageSince')) { return $null }
        if ([string]$run.State -eq 'DOWN') { return $null }
        if ([bool]$run.OutageUnknown) { return $null }
        if ($null -ne $run.OutageSince) { return $null }
        if ([int]$run.OutageCount -le 0) { return 0 }
        $seconds = [int][Math]::Round([double]$run.OutageTotal)
        if ($seconds -lt 1) { $seconds = 1 }
        return $seconds
    } catch { return $null }
}

function Get-SwishPortOwners {
    # The process ids that have a LISTENING TCP socket on the port (netstat.exe -ano, IPv4 and IPv6; the local
    # address must end in exactly ':<port>'). Nothing when the port is free. Use as @(Get-SwishPortOwners -Port n).
    param([int]$Port)
    $ids = @()
    $netstat = Resolve-SwishTool -Name 'netstat.exe'
    $suffix = ':' + $Port
    foreach ($protocol in @('tcp', 'tcpv6')) {
        $result = $null
        try { $result = Invoke-SwishCapture -FilePath $netstat -Arguments ('-ano -p ' + $protocol) -TimeoutSec 30 } catch { $result = $null }
        if ($null -eq $result) { continue }
        foreach ($line in ([string]$result.StdOut -split "`r?`n")) {
            $parts = @($line.Trim() -split '\s+')
            if ($parts.Count -lt 4) { continue }
            if ($parts[0] -ne 'TCP') { continue }
            $local = [string]$parts[1]
            $remote = [string]$parts[2]
            $last = [string]$parts[$parts.Count - 1]
            if (-not $local.EndsWith($suffix, [System.StringComparison]::Ordinal)) { continue }
            # A listening socket has no remote end (the word LISTENING is translated on some Windows versions).
            $listening = ($parts[3] -eq 'LISTENING') -or ($remote -eq '0.0.0.0:0') -or ($remote -eq '[::]:0') -or ($remote -eq '*:*')
            if (-not $listening) { continue }
            if ($last -match '^[0-9]+$') {
                $id = [int]$last
                if ($ids -notcontains $id) { $ids += $id }
            }
        }
    }
    return $ids
}

function Get-SwishProcessName {
    # The name of a running process ('node'), or '' when there is no such process.
    param([int]$ProcessId)
    try { return [string]([System.Diagnostics.Process]::GetProcessById($ProcessId)).ProcessName } catch { return '' }
}

function Clear-SwishPort {
    # After a stop: nothing may still LISTEN on the app's port. A node.exe that does is an orphan of this app
    # and is ended with everything it started; any other program is never touched - that is a failure.
    param([int]$Port, [string]$Service)
    $run = Get-SwishRun
    $owners = @(Get-SwishPortOwners -Port $Port)
    if ($owners.Count -eq 0) { return }
    $killed = $false
    foreach ($owner in $owners) {
        $name = Get-SwishProcessName -ProcessId $owner
        if ($name -eq '') { continue }
        if ($name -ieq 'node') {
            Write-SwishLine ('   Port ' + $Port + ' is still held by node.exe (process ' + $owner + '), a left-over of this app. Ending it ...')
            $run.KilledOrphan = $true
            $run.ServiceTouched = $true
            Open-SwishOutage
            $victim = $null
            try { $victim = [System.Diagnostics.Process]::GetProcessById($owner) } catch { $victim = $null }
            if ($null -ne $victim -and [string]$victim.ProcessName -ieq 'node') {
                Stop-SwishProcessTree -ProcessId $owner -Process $victim
                $killed = $true
            }
        } else {
            throw (New-SwishFailure -Message ('port ' + $Port + ' is still held by ' + $name + ' (process ' + $owner + ') after the stop of ' + $Service + '. This deploy never ends a program it does not know - nothing was killed. Find out what uses the port, then run the deploy again'))
        }
    }
    for ($i = 0; $i -lt 20; $i++) {
        if (@(Get-SwishPortOwners -Port $Port).Count -eq 0) {
            if ($killed) { Add-SwishNote ('a left-over node.exe of ' + $Service + ' still held port ' + $Port + ' after the stop and was ended.') }
            return
        }
        Start-Sleep -Milliseconds 500
    }
    throw (New-SwishFailure -Message ('port ' + $Port + ' is still in use 10 s after ' + $Service + ' was stopped'))
}

function Stop-SwishService {
    # sc.exe stop, then wait (1 s steps) for STOPPED up to -Seconds, then make sure the app's port is free
    # (Clear-SwishPort). A service that is already stopped is fine. No STOPPED in time: the same port rule;
    # when the port is free the deploy goes on with a NOTE, otherwise it fails.
    param([int]$Seconds = 90)
    Assert-SwishMayChange -Command 'Stop-SwishService'
    $run = Get-SwishRun
    $service = [string]$run.Service
    if ($service -eq '') { throw (New-SwishFailure -Message 'no Windows service is known for this app') }
    if ($Seconds -lt 1) { $Seconds = 1 }
    $run.StopSeconds = $Seconds
    $state = Get-SwishServiceState -Name $service
    if ($state -eq 'MISSING') { throw (New-SwishFailure -Message ('the Windows service ' + $service + ' does not exist (any more)')) }
    $timedOut = $false
    $alreadyStopped = $false
    if ($state -eq 'STOPPED') {
        $alreadyStopped = $true
        Write-SwishLine ('   ' + $service + ' is already stopped.')
    } else {
        Write-SwishLine ('   Stopping ' + $service + ' ...')
        $run.ServiceTouched = $true
        $run.StoppedByRun = $true
        Open-SwishOutage
        $answer = Invoke-SwishSc -Arguments ('stop "' + $service + '"')
        $lastAsk = [DateTime]::UtcNow
        if ($answer.ExitCode -eq 5) { throw (New-SwishFailure -Message ($service + ' could not be stopped: access denied (administrator rights are needed)')) }
        if ($answer.ExitCode -eq 1051) { throw (New-SwishFailure -Message ($service + ' could not be stopped: other running services depend on it (' + (Get-SwishScMessage $answer) + ')')) }
        $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
        while ($true) {
            $state = Get-SwishServiceState -Name $service
            if ($state -eq 'STOPPED') { break }
            if ($state -eq 'MISSING') { throw (New-SwishFailure -Message ('the Windows service ' + $service + ' does not exist (any more)')) }
            if ([DateTime]::UtcNow -ge $deadline) { $timedOut = $true; break }
            # The request is not always taken at once (a service that is just starting): ask again every 5 s
            # for as long as the service is not on its way down.
            if ($state -ne 'STOP_PENDING' -and ([DateTime]::UtcNow - $lastAsk).TotalSeconds -ge 5) {
                $answer = Invoke-SwishSc -Arguments ('stop "' + $service + '"')
                $lastAsk = [DateTime]::UtcNow
            }
            Start-Sleep -Seconds 1
        }
    }
    Clear-SwishPort -Port ([int]$run.Port) -Service $service
    if ($timedOut) {
        Add-SwishNote ($service + ' did not report STOPPED within ' + $Seconds + ' s (state: ' + $state + '); nothing listens on port ' + $run.Port + ' any more, so the deploy went on.')
    } elseif (-not $alreadyStopped) {
        Write-SwishLine ('   OK - ' + $service + ' is stopped.')
    }
}

function Start-SwishService {
    # sc.exe start (a service that already runs is fine), then wait for RUNNING up to -Seconds.
    # While the service is still STOP_PENDING the start is asked again every 3 s; a service that is plainly
    # STOPPED gets three tries in all (the first and two more, 3 s apart).
    # Not RUNNING in time, or stopped again after the third try: failure. PAUSED (NSSM pauses a service whose app
    # exits right after each start, while it waits to try again) and a service that Windows started but that is
    # stopped again: "the app keeps exiting right after it starts" (its own error log tells why).
    param([int]$Seconds = 60)
    Assert-SwishMayChange -Command 'Start-SwishService'
    $run = Get-SwishRun
    $service = [string]$run.Service
    if ($service -eq '') { throw (New-SwishFailure -Message 'no Windows service is known for this app') }
    if ($Seconds -lt 1) { $Seconds = 1 }
    $run.StartSeconds = $Seconds
    $state = Get-SwishServiceState -Name $service
    if ($state -eq 'MISSING') { throw (New-SwishFailure -Message ('the Windows service ' + $service + ' does not exist (any more)')) }
    if ($state -eq 'PAUSED') { throw (New-SwishFailure -Message ($service + ' is PAUSED: ' + (Get-SwishExitingText))) }
    if ($state -eq 'RUNNING') {
        Write-SwishLine ('   ' + $service + ' is already running.')
        return
    }
    Write-SwishLine ('   Starting ' + $service + ' ...')
    $run.ServiceTouched = $true
    Set-SwishOutageUnknown
    $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
    $asked = 0
    $tries = 0
    $lastAsk = [DateTime]::MinValue
    $lastCode = 0
    $lastText = ''
    while ($true) {
        $now = [DateTime]::UtcNow
        $ask = $false
        if ($asked -eq 0) { $ask = $true }
        elseif (($now - $lastAsk).TotalSeconds -ge 3) {
            if ($state -eq 'STOP_PENDING') { $ask = $true }
            elseif ($state -eq 'STOPPED' -and $tries -lt 3) { $ask = $true }
        }
        if ($ask) {
            if ($state -ne 'STOP_PENDING') { $tries++ }
            $answer = Invoke-SwishSc -Arguments ('start "' + $service + '"')
            $asked++
            $lastAsk = [DateTime]::UtcNow
            $lastCode = [int]$answer.ExitCode
            $lastText = ''
            if ($lastCode -ne 0 -and $lastCode -ne 1056) { $lastText = Get-SwishScMessage $answer }
            if ($lastCode -eq 5) { throw (New-SwishFailure -Message ($service + ' could not be started: access denied (administrator rights are needed)')) }
        }
        Start-Sleep -Seconds 1
        $state = Get-SwishServiceState -Name $service
        if ($state -eq 'RUNNING') { break }
        $now = [DateTime]::UtcNow
        $why = ''
        if ($lastText -ne '') { $why = ' Windows said: ' + $lastText }
        if ($state -eq 'MISSING') { throw (New-SwishFailure -Message ('the Windows service ' + $service + ' does not exist (any more)')) }
        if ($state -eq 'PAUSED') { throw (New-SwishFailure -Message ($service + ' was started but is PAUSED now: ' + (Get-SwishExitingText))) }
        if ($now -ge $deadline) {
            throw (New-SwishFailure -Message ($service + ' did not reach RUNNING within ' + $Seconds + ' s (state now: ' + $state + ').' + $why))
        }
        if ($state -eq 'STOPPED' -and $tries -ge 3 -and ($now - $lastAsk).TotalSeconds -ge 3) {
            if ($lastCode -eq 0) { throw (New-SwishFailure -Message ($service + ' could not be started: Windows started it ' + $tries + ' times and each time it stopped again - ' + (Get-SwishExitingText))) }
            throw (New-SwishFailure -Message ($service + ' could not be started: it is stopped again after ' + $tries + ' tries.' + $why))
        }
    }
    $run.StartedByRun = $true
    $run.ChangedSinceStart = $false
    Write-SwishLine ('   OK - ' + $service + ' is running.')
}

function Get-SwishExitingText {
    # The words for an app whose process ends right after the service starts it.
    return 'the app keeps exiting right after it starts - see the service''s error log'
}

function Restart-SwishService {
    # Stop + Start.
    param([int]$StopSeconds = 90, [int]$StartSeconds = 60)
    Stop-SwishService -Seconds $StopSeconds
    Start-SwishService -Seconds $StartSeconds
}

function ConvertTo-SwishDirKey {
    # A folder path in the form used to compare AppDirectory values: back slashes, no trailing slash, no quotes.
    param([AllowNull()][AllowEmptyString()][string]$Path)
    if ([string]::IsNullOrEmpty($Path)) { return '' }
    $p = $Path.Trim().Trim([char]34).Trim().Replace('/', '\')
    while ($p.Length -gt 1 -and $p.EndsWith('\', [System.StringComparison]::Ordinal)) { $p = $p.Substring(0, $p.Length - 1) }
    return $p
}

function Open-SwishRegistryKey {
    # A registry key given as 'HKLM:\...' or 'HKCU:\...', opened read-only ($null when it does not exist).
    param([string]$Path)
    $match = [regex]::Match([string]$Path, '^(HKLM|HKEY_LOCAL_MACHINE|HKCU|HKEY_CURRENT_USER):?\\(.+)$', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
    if (-not $match.Success) { throw (New-SwishFailure -Message ('"' + $Path + '" is not a registry path this library can read')) }
    $hive = [Microsoft.Win32.Registry]::LocalMachine
    if ($match.Groups[1].Value -match '^(HKCU|HKEY_CURRENT_USER)$') { $hive = [Microsoft.Win32.Registry]::CurrentUser }
    return $hive.OpenSubKey($match.Groups[2].Value.TrimEnd('\'), $false)
}

function Get-SwishServicesKeyPath {
    # Where the services are registered. Test mode only: SWISH_TEST_SERVICES_REG replaces the real key.
    $path = $script:SwishServicesKey
    if ((Test-SwishTestMode) -and -not [string]::IsNullOrEmpty($env:SWISH_TEST_SERVICES_REG)) { $path = [string]$env:SWISH_TEST_SERVICES_REG }
    return $path
}

function Get-SwishServiceRegistryInfo {
    # What the registry says about one service: @{ AppDirectory; AppParameters; Application } (NSSM, in
    # <name>\Parameters) and ImagePath (the service's own command line). '' for a value that is not there or
    # cannot be read. Read-only.
    param([string]$Name)
    $info = @{ AppDirectory = ''; AppParameters = ''; Application = ''; ImagePath = '' }
    $root = $null
    try {
        $root = Open-SwishRegistryKey -Path (Get-SwishServicesKeyPath)
        if ($null -ne $root) {
            $service = $root.OpenSubKey($Name, $false)
            if ($null -ne $service) {
                try {
                    try { $info.ImagePath = [string]$service.GetValue('ImagePath', '') } catch { }
                    $parameters = $service.OpenSubKey('Parameters', $false)
                    if ($null -ne $parameters) {
                        try {
                            foreach ($valueName in @('AppDirectory', 'AppParameters', 'Application')) {
                                try { $info[$valueName] = [string]$parameters.GetValue($valueName, '') } catch { }
                            }
                        } finally { $parameters.Close() }
                    }
                } finally { $service.Close() }
            }
        }
    } catch { }
    finally { if ($null -ne $root) { try { $root.Close() } catch { } } }
    return $info
}

function Get-SwishServiceAppDirectory {
    # The NSSM AppDirectory of one service ('' when it has none or the key cannot be read).
    param([string]$Name)
    return [string](Get-SwishServiceRegistryInfo -Name $Name).AppDirectory
}

function Find-SwishPathInText {
    # Spec addendum D14 (c): the folder of -Folders that a start command points into, or ''. A folder counts when
    # the text holds it followed by a path boundary - "\", a double quote, a space or the end of the text - so
    # A:\PMO\dist\server.js and "A:\PMO" match A:\PMO, but A:\PMO-old\server.js does not. Upper / lower case and
    # the kind of slash do not matter.
    param([AllowNull()][AllowEmptyString()][string]$Text, [string[]]$Folders = @())
    if ([string]::IsNullOrEmpty($Text)) { return '' }
    $hay = $Text.Replace('/', '\')
    foreach ($folder in @($Folders)) {
        $needle = ConvertTo-SwishDirKey $folder
        if ($needle -eq '') { continue }
        $from = 0
        while ($from -le ($hay.Length - $needle.Length)) {
            $at = $hay.IndexOf($needle, $from, [System.StringComparison]::OrdinalIgnoreCase)
            if ($at -lt 0) { break }
            $end = $at + $needle.Length
            if ($end -ge $hay.Length) { return [string]$folder }
            $next = [int]$hay[$end]
            if ($next -eq 92 -or $next -eq 34 -or $next -eq 32) { return [string]$folder }
            $from = $at + 1
        }
    }
    return ''
}

function Format-SwishStartCommand {
    # The start command of a service for a message: NSSM's Application + AppParameters, else the ImagePath.
    param($Info)
    $text = ''
    if ([string]$Info.Application -ne '') { $text = ([string]$Info.Application + ' ' + [string]$Info.AppParameters).Trim() }
    elseif ([string]$Info.ImagePath -ne '') { $text = ([string]$Info.ImagePath + ' ' + [string]$Info.AppParameters).Trim() }
    elseif ([string]$Info.AppParameters -ne '') { $text = [string]$Info.AppParameters }
    $text = ConvertTo-SwishOneLine $text
    if ($text -eq '') { return '(no start command in the registry)' }
    if ($text.Length -gt 300) { $text = $text.Substring(0, 300) + ' ...' }
    return $text
}

function Find-SwishServicesByDirectory {
    # The names of all services whose NSSM AppDirectory is EXACTLY one of the folders (upper / lower case,
    # the kind of slash and a trailing slash do not matter). Use as @(Find-SwishServicesByDirectory ...).
    param([string[]]$Directories = @())
    $wanted = @()
    foreach ($dir in @($Directories)) { $key = ConvertTo-SwishDirKey $dir; if ($key -ne '') { $wanted += $key } }
    $found = @()
    if ($wanted.Count -eq 0) { return $found }
    $root = Open-SwishRegistryKey -Path (Get-SwishServicesKeyPath)
    if ($null -eq $root) { return $found }
    try {
        foreach ($name in @($root.GetSubKeyNames())) {
            $value = ''
            try {
                $parameters = $root.OpenSubKey(([string]$name + '\Parameters'), $false)
                if ($null -ne $parameters) {
                    try { $value = [string]$parameters.GetValue('AppDirectory', '') } finally { $parameters.Close() }
                }
            } catch { $value = '' }
            if ($value -eq '') { continue }
            $key = ConvertTo-SwishDirKey $value
            foreach ($want in $wanted) {
                if ([string]::Equals($key, $want, [System.StringComparison]::OrdinalIgnoreCase)) { $found += [string]$name; break }
            }
        }
    } finally { try { $root.Close() } catch { } }
    return $found
}

function Resolve-SwishService {
    # Engine step E2: which Windows service runs this app. Returns @{ Name; Problem; Note }.
    #   A name was given and exists -> it belongs to this app when (spec addendum D14) it has no NSSM
    #   AppDirectory, or its AppDirectory is one of ServiceDirs, or its start command (NSSM AppParameters or
    #   Application, or the ImagePath) points into Root or one of ServiceDirs (then with a NOTE). Otherwise a
    #   Problem: it is another app's service and is never touched.
    #   No name, or the named service does not exist -> search the services whose AppDirectory is EXACTLY one
    #   of ServiceDirs: one match = use it; several = the single RUNNING one; else a Problem (nothing changed).
    $run = Get-SwishRun
    $answer = @{ Name = ''; Problem = ''; Note = '' }
    $given = ([string]$run.Service).Trim()
    $dirs = @($run.ServiceDirs)
    $dirText = ($dirs -join ' or ')
    $givenMissing = $false
    if ($given -ne '') {
        $state = Get-SwishServiceState -Name $given
        if ($state -eq 'UNKNOWN') {
            $answer.Problem = 'the state of the Windows service ' + $given + ' could not be read (sc.exe query). Nothing was changed.'
            return $answer
        }
        if ($state -ne 'MISSING') {
            $registry = Get-SwishServiceRegistryInfo -Name $given
            $appDirectory = [string]$registry.AppDirectory
            if ($appDirectory -ne '') {
                $key = ConvertTo-SwishDirKey $appDirectory
                $match = $false
                foreach ($dir in $dirs) { if ([string]::Equals($key, (ConvertTo-SwishDirKey $dir), [System.StringComparison]::OrdinalIgnoreCase)) { $match = $true; break } }
                if (-not $match) {
                    $folders = @([string]$run.Root)
                    foreach ($dir in $dirs) { if (-not [string]::Equals((ConvertTo-SwishDirKey $dir), (ConvertTo-SwishDirKey ([string]$run.Root)), [System.StringComparison]::OrdinalIgnoreCase)) { $folders += [string]$dir } }
                    $hit = ''
                    $where = ''
                    foreach ($pair in @(@('AppParameters', [string]$registry.AppParameters), @('Application', [string]$registry.Application), @('ImagePath', [string]$registry.ImagePath))) {
                        $hit = Find-SwishPathInText -Text ([string]$pair[1]) -Folders $folders
                        if ($hit -ne '') { $where = [string]$pair[0]; break }
                    }
                    if ($hit -eq '') {
                        $answer.Problem = 'the Windows service ' + $given + ' starts ' + $appDirectory + ' / ' + (Format-SwishStartCommand $registry) + ', not ' + ($folders -join ' or ') + '. It was not touched, so the wrong app cannot be stopped. Nothing was changed.'
                        return $answer
                    }
                    $answer.Note = 'the NSSM AppDirectory of the Windows service ' + $given + ' is ' + $appDirectory + ', not ' + $dirText + ', but its start command (' + $where + ') points into ' + $hit + ', so it was taken as the service of ' + $run.Name + '.'
                }
            }
            $answer.Name = $given
            return $answer
        }
        $givenMissing = $true
    }
    $names = @()
    try { $names = @(Find-SwishServicesByDirectory -Directories $dirs) }
    catch {
        $answer.Problem = 'the Windows services could not be searched (' + (Get-SwishErrorInfo $_).Message + '). Nothing was changed.'
        return $answer
    }
    # A registry entry whose service does not exist (any more) does not count.
    $real = @()
    $running = @()
    foreach ($name in $names) {
        $state = Get-SwishServiceState -Name $name
        if ($state -eq 'MISSING') { continue }
        $real += $name
        if ($state -eq 'RUNNING') { $running += $name }
    }
    $prefix = ''
    if ($givenMissing) { $prefix = 'the Windows service ' + $given + ' does not exist on this server, and ' }
    if ($real.Count -eq 0) {
        $answer.Problem = $prefix + 'no Windows service runs ' + $dirText + '. Nothing was changed.'
        return $answer
    }
    $pick = ''
    if ($real.Count -eq 1) { $pick = [string]$real[0] }
    elseif ($running.Count -eq 1) { $pick = [string]$running[0] }
    else {
        $answer.Problem = 'several Windows services run ' + $dirText + ': ' + ($real -join ', ') + ' (' + $running.Count + ' of them running). The deploy cannot tell which one to use. Nothing was changed.'
        return $answer
    }
    $answer.Name = $pick
    if ($givenMissing) { $answer.Note = 'the Windows service ' + $given + ' does not exist on this server; the service ' + $pick + ' runs ' + $dirText + ' and was used instead.' }
    elseif ($real.Count -gt 1) { $answer.Note = 'several Windows services run ' + $dirText + ' (' + ($real -join ', ') + '); the running one, ' + $pick + ', was used.' }
    return $answer
}

# ---------------------------------------------------------------------------------------------------------------------
#  HTTP checks: the sign-on route (spec section 8) and "does the app answer"
# ---------------------------------------------------------------------------------------------------------------------

function Invoke-SwishHttpGet {
    # One GET without following redirects, without a proxy and without a token:
    # @{ Answered; Status; ContentType; WwwAuthenticate (bool: the answer has that header); Error }.
    # ANY HTTP answer counts as answered. Never throws. In test mode an address that is not on this computer is
    # not asked at all (addendum D15): no answer, Error says why.
    param([string]$Url, [int]$TimeoutSec = 5)
    $answer = @{ Answered = $false; Status = 0; ContentType = ''; WwwAuthenticate = $false; Error = '' }
    if ((Test-SwishTestMode) -and -not (Test-SwishLoopbackUrl $Url)) {
        $answer.Error = 'not sent: in test mode only this computer is contacted'
        return $answer
    }
    $response = $null
    try {
        if ($Url -like 'https:*') {
            # TLS 1.2 must be allowed (old .NET defaults stop at TLS 1.0). 0 = "let Windows choose": leave it.
            try {
                $current = [int][System.Net.ServicePointManager]::SecurityProtocol
                if ($current -ne 0 -and ($current -band 3072) -eq 0) {
                    [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]($current -bor 3072)
                }
            } catch { }
        }
        $request = [System.Net.HttpWebRequest][System.Net.WebRequest]::Create($Url)
        $request.Method = 'GET'
        $request.AllowAutoRedirect = $false
        $request.Proxy = $null
        $request.KeepAlive = $false
        $request.Timeout = [Math]::Max(1, $TimeoutSec) * 1000
        $request.ReadWriteTimeout = [Math]::Max(1, $TimeoutSec) * 1000
        $request.UserAgent = 'SWiSH-World-deploy'
        try { $response = $request.GetResponse() }
        catch {
            $web = $null
            $walk = $_.Exception
            while ($null -ne $walk) {
                if ($walk -is [System.Net.WebException]) { $web = $walk; break }
                $walk = $walk.InnerException
            }
            if ($null -ne $web -and $null -ne $web.Response) { $response = $web.Response }
            else {
                if ($null -ne $web) { $answer.Error = [string]$web.Status } else { $answer.Error = ConvertTo-SwishOneLine ([string]$_.Exception.Message) }
                return $answer
            }
        }
        $answer.Status = [int]$response.StatusCode
        $type = ''
        try { $type = [string]$response.ContentType } catch { $type = '' }
        if ($null -eq $type) { $type = '' }
        $answer.ContentType = $type.Trim()
        try { $answer.WwwAuthenticate = ($null -ne $response.Headers.Get('WWW-Authenticate')) } catch { $answer.WwwAuthenticate = $false }
        $answer.Answered = $true
        return $answer
    } catch {
        $answer.Answered = $false
        $answer.Error = ConvertTo-SwishOneLine ([string]$_.Exception.Message)
        return $answer
    } finally {
        if ($null -ne $response) { try { $response.Close() } catch { } }
    }
}

function Test-SwishHandoff {
    # One request to a sign-on route and what the answer means: @{ State; Status; ContentType; Detail }.
    #   READY      HTTP 401 or 429 AND Content-Type starts with text/plain (the route of this release is there
    #              and has its secret; an OLD build answers 401 as JSON from its auth middleware)
    #   NO_SECRET  HTTP 500 AND text/plain (the route is there; the app does not see the secret)
    #   OTHER      any other HTTP answer (404, 3xx, 200, 401 / 403 that is not text/plain, ...)
    #   NO_ANSWER  no HTTP answer (refused, time-out, DNS, TLS)
    param([string]$Url, [int]$TimeoutSec = 5)
    $result = @{ State = 'NO_ANSWER'; Status = 0; ContentType = ''; Detail = '' }
    $http = Invoke-SwishHttpGet -Url $Url -TimeoutSec $TimeoutSec
    if (-not $http.Answered) {
        $result.Detail = 'no HTTP answer'
        if ([string]$http.Error -ne '') { $result.Detail = 'no HTTP answer (' + [string]$http.Error + ')' }
        return $result
    }
    $status = [int]$http.Status
    $type = [string]$http.ContentType
    $plain = $type.StartsWith('text/plain', [System.StringComparison]::OrdinalIgnoreCase)
    $result.Status = $status
    $result.ContentType = $type
    if (($status -eq 401 -or $status -eq 429) -and $plain) { $result.State = 'READY' }
    elseif ($status -eq 500 -and $plain) { $result.State = 'NO_SECRET' }
    else { $result.State = 'OTHER' }
    $shown = $type
    if ($shown -eq '') { $shown = 'no content type' }
    $result.Detail = 'HTTP ' + $status + ' (' + $shown + ')'
    return $result
}

function Wait-SwishHttp {
    # $true as soon as ANY HTTP answer arrives from the URL, $false when none came within -Seconds.
    # At least one request is always made.
    #   -Watch   (New-SwishStartWatch) a wait after a start: while nothing answers, the service is asked about
    #            every 10 s (Test-SwishStartWatch); when it is stopped / paused / its process is gone, the wait
    #            ends at once with $false and $Watch.Problem says why.
    param([string]$Url, [int]$Seconds = 60, $Watch = $null)
    $deadline = [DateTime]::UtcNow.AddSeconds([Math]::Max(0, $Seconds))
    while ($true) {
        $left = ($deadline - [DateTime]::UtcNow).TotalSeconds
        $timeout = 5
        if ($left -lt 5) { $timeout = [int][Math]::Max(2, [Math]::Ceiling($left)) }
        $http = Invoke-SwishHttpGet -Url $Url -TimeoutSec $timeout
        if ($http.Answered) {
            # the app of the running deploy answers on its own port: an outage of this run (if any) is over
            try { if ($script:Swish -is [System.Collections.IDictionary] -and $Url.StartsWith((Get-SwishLocalUrl -Path '/'), [System.StringComparison]::OrdinalIgnoreCase)) { Close-SwishOutage } } catch { }
            return $true
        }
        if ($Watch -is [System.Collections.IDictionary]) {
            $problem = Test-SwishStartWatch -Watch $Watch
            if ($problem -ne '') { $Watch.Problem = $problem; return $false }
        }
        if ([DateTime]::UtcNow -ge $deadline) { return $false }
        Start-Sleep -Seconds 1
    }
}

function Get-SwishLocalUrl {
    # http://127.0.0.1:<port><path> of the running deploy's app.
    param([string]$Path = '/')
    $run = Get-SwishRun
    $p = [string]$Path
    if ($p -eq '') { $p = '/' }
    if (-not $p.StartsWith('/', [System.StringComparison]::Ordinal)) { $p = '/' + $p }
    return ('http://127.0.0.1:' + [string]$run.Port + $p)
}

function Set-SwishHandoffLocal {
    # Remembers the latest answer of the local sign-on route for the result.
    param($Probe)
    $run = Get-SwishRun
    $run.HandoffLocal = [string]$Probe.State
    $run.HandoffLocalDetail = [string]$Probe.Detail
    $run.HandoffLocalStatus = [int]$Probe.Status
}

function Get-SwishHandoffFailure {
    # The failure text for a local sign-on route that answers, but not as the route of this release.
    param($Probe, [string]$Url)
    $run = Get-SwishRun
    if ([string]$Probe.State -eq 'NO_SECRET') {
        $files = @($run.SettingsFiles)
        $where = 'No settings file was written by this deploy.'
        if ($files.Count -gt 0) { $where = 'This deploy wrote it to ' + ($files -join ', ') + ' - the service reads another settings file, or it was not restarted after the change.' }
        return ('the sign-on route answered ' + [string]$Probe.Detail + ': the running app does not see ' + $script:SwishSecretKey + '. ' + $where)
    }
    $hint = ([string]$run.OldBuildHint).Trim()
    $text = $Url + ' answered ' + [string]$Probe.Detail + ' - this is not the sign-on route of this release.'
    if ($hint -ne '') { $text = $text + ' ' + $hint }
    return $text
}

function Confirm-SwishHandoff {
    # Waits for the app's own sign-on route (http://127.0.0.1:<port><Handoff>) after a start and fails unless
    # it is READY. One request every 2 s at most (the routes limit failed attempts).
    #   no answer yet        -> keep waiting up to -Seconds (a "still waiting" line every 30 s); meanwhile the
    #                           service is asked about every 10 s (Test-SwishStartWatch): stopped, paused or its
    #                           process gone -> failure at once ("the app stopped right after the start")
    #   READY                -> done
    #   NO_SECRET / OTHER    -> 3 more checks, 2 s apart (start-up race); still not READY -> failure at once
    param([int]$Seconds = 0)
    $run = Get-SwishRun
    if ([string]$run.Handoff -eq '') { throw (New-SwishFailure -Message 'this app has no sign-on route to check (Handoff is empty)') }
    if ($Seconds -le 0) { $Seconds = [int]$run.ProbeSeconds }
    $url = Get-SwishLocalUrl -Path ([string]$run.Handoff)
    Write-SwishLine ('   Checking the sign-on route ' + $url + ' ...')
    $started = [DateTime]::UtcNow
    $deadline = $started.AddSeconds($Seconds)
    $lastSaid = $started
    $strikes = 0
    $watch = New-SwishStartWatch
    while ($true) {
        $asked = [DateTime]::UtcNow
        $probe = Test-SwishHandoff -Url $url -TimeoutSec 5
        Set-SwishHandoffLocal -Probe $probe
        # any HTTP answer: the app answers again (an outage of this run is over)
        if ($probe.State -ne 'NO_ANSWER') { Close-SwishOutage }
        if ($probe.State -eq 'READY') {
            Write-SwishLine ('   OK - the sign-on route is ready (' + $probe.Detail + ').')
            return
        }
        if ($probe.State -eq 'NO_ANSWER') {
            $strikes = 0
            $gone = Test-SwishStartWatch -Watch $watch
            if ($gone -ne '') { throw (New-SwishFailure -Message ($gone + ' (port ' + $run.Port + ' had not answered)')) }
        }
        else {
            $strikes++
            if ($strikes -ge 4) { throw (New-SwishFailure -Message (Get-SwishHandoffFailure -Probe $probe -Url $url)) }
        }
        $now = [DateTime]::UtcNow
        if ($now -ge $deadline) {
            if ($probe.State -eq 'NO_ANSWER') { throw (New-SwishFailure -Message ('port ' + $run.Port + ' did not answer within ' + $Seconds + ' s (' + $url + ')')) }
            throw (New-SwishFailure -Message (Get-SwishHandoffFailure -Probe $probe -Url $url))
        }
        if (($now - $lastSaid).TotalSeconds -ge 30) {
            Write-SwishLine ('   ... still waiting for port ' + $run.Port + ' (' + [int]($now - $started).TotalSeconds + ' s so far)')
            $lastSaid = $now
        }
        $pause = 2000 - [int]($now - $asked).TotalMilliseconds
        if ($pause -gt 0) { Start-Sleep -Milliseconds $pause }
    }
}

# ---------------------------------------------------------------------------------------------------------------------
#  Release files: manifest, server-file check, backup, copy, restore (spec section 5)
# ---------------------------------------------------------------------------------------------------------------------

function Assert-SwishMayChange {
    # Spec addendum D10: App.PreCheck only looks. A command of this library that changes the app (or the server)
    # stops the deploy when the PreCheck uses it - before it changes anything.
    param([string]$Command)
    $run = $script:Swish
    if ($null -ne $run -and $run -is [System.Collections.IDictionary] -and $run.Contains('InPreCheck') -and [bool]$run['InPreCheck']) {
        throw (New-SwishFailure -Message ($Command + ' cannot be used in App.PreCheck: the PreCheck only looks and must not change anything (an error in the recipe)'))
    }
}

function Set-SwishChanged {
    # Something of the app is about to change: the service must be (re)started after it, and a failure from
    # here on needs a roll-back. Call it BEFORE the change, so a change that fails half-way is covered too.
    # App.PreCheck only looks (spec addendum D10): what it runs (node -v) does not count as a change.
    if ($null -eq $script:Swish) { return }
    if ([string]$script:Swish.Phase -eq 'precheck') { return }
    $script:Swish.ChangedSinceStart = $true
    $script:Swish.AnythingChanged = $true
}

function ConvertTo-SwishRelPath {
    # A manifest path ('server/index.ts') as a checked relative Windows path ('server\index.ts').
    # '' when it is not a plain relative path: rooted, a drive letter, '..', an empty part, or a character or
    # ending Windows does not keep.
    param([AllowNull()][AllowEmptyString()][string]$Path)
    if ([string]::IsNullOrEmpty($Path)) { return '' }
    $p = $Path.Replace('/', '\')
    if ($p.IndexOf([char]58) -ge 0) { return '' }
    $bad = [char[]]@([char]34, [char]60, [char]62, [char]124, [char]42, [char]63)
    foreach ($part in $p.Split([char]92)) {
        if ($part -eq '' -or $part -eq '.' -or $part -eq '..') { return '' }
        if ($part.IndexOfAny($bad) -ge 0) { return '' }
        foreach ($ch in $part.ToCharArray()) { if ([int]$ch -lt 32) { return '' } }
        $last = [int]$part[$part.Length - 1]
        if ($last -eq 32 -or $last -eq 46) { return '' }
    }
    return $p
}

function Test-SwishHashText {
    # True when the text is a SHA-256 in the form the manifest uses: exactly 64 lower-case hex digits.
    param([AllowNull()][AllowEmptyString()][string]$Text)
    if ([string]::IsNullOrEmpty($Text)) { return $false }
    return ($Text -cmatch '^[0-9a-f]{64}\z')
}

function Read-SwishManifest {
    # Loads and checks the manifest of a release (spec section 5). Returns
    #   @{ Path; Code; ServerFolder; BuiltAt; Release; Check; Files; Retire }
    #   Files   @{ Path ('server/index.ts'); Rel ('server\index.ts'); New; Delivered; DeliveredLf; Accepted;
    #              AcceptedLf; Special } for every file of the release, in the order of the manifest
    #   Retire  @{ Path; Rel } for every file this release removes
    #   Check   $false when the manifest says "check": false (the hub: never checked against the server)
    # -Code: the manifest must be for this app. Anything wrong is a clean failure; nothing was changed yet.
    param([string]$Path, [string]$Code = '')
    if ([string]::IsNullOrEmpty($Path)) { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message 'no manifest file was named. Nothing was changed.') }
    $full = ConvertTo-SwishFullPath $Path
    if (-not [System.IO.File]::Exists($full)) { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ('the manifest ' + $full + ' does not exist. The copy of the deploy folder is incomplete - copy it again. Nothing was changed.')) }
    $data = $null
    try { $data = Read-SwishJsonFile -Path $full }
    catch { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ('the manifest ' + $full + ' could not be read (' + (Get-SwishErrorInfo $_).Message + '). The copy of the deploy folder is damaged - copy it again. Nothing was changed.')) }
    $broken = 'the manifest ' + $full + ' is not valid: '
    $tail = '. Nothing was changed.'
    if (-not ($data -is [System.Collections.IDictionary])) { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ($broken + 'it is not a JSON object' + $tail)) }
    $manifest = @{ Path = $full; Code = ''; ServerFolder = ''; BuiltAt = ''; Release = ''; Check = $true; Files = @(); Retire = @() }
    $manifest.Code = ([string](Get-SwishMapValue $data 'code' '')).Trim().ToUpperInvariant()
    $manifest.ServerFolder = [string](Get-SwishMapValue $data 'serverFolder' '')
    $manifest.BuiltAt = [string](Get-SwishMapValue $data 'builtAt' '')
    $manifest.Release = [string](Get-SwishMapValue $data 'release' '')
    $check = Get-SwishMapValue $data 'check' $true
    if (($check -is [bool]) -and (-not $check)) { $manifest.Check = $false }
    if ($manifest.Code -eq '') { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ($broken + 'it names no app code' + $tail)) }
    if ($Code -ne '' -and -not [string]::Equals($manifest.Code, $Code.Trim(), [System.StringComparison]::OrdinalIgnoreCase)) {
        throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ('the manifest ' + $full + ' belongs to ' + $manifest.Code + ', not to ' + $Code + $tail))
    }
    if (-not $data.Contains('files') -or $null -eq $data['files'] -or ($data['files'] -is [string]) -or -not ($data['files'] -is [System.Collections.IEnumerable])) {
        throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ($broken + 'it has no list of files' + $tail))
    }
    $seen = @{}
    $files = New-Object System.Collections.ArrayList
    foreach ($item in @(Get-SwishMapList $data 'files')) {
        if (-not ($item -is [System.Collections.IDictionary])) { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ($broken + 'an entry of "files" is not an object' + $tail)) }
        $path = [string](Get-SwishMapValue $item 'path' '')
        $rel = ConvertTo-SwishRelPath $path
        if ($rel -eq '') { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ($broken + 'the file path "' + $path + '" is not a plain relative path' + $tail)) }
        $key = $rel.ToLowerInvariant()
        if ($seen.ContainsKey($key)) { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ($broken + 'the file "' + $path + '" is listed twice' + $tail)) }
        $seen[$key] = $true
        $special = ([string](Get-SwishMapValue $item 'special' '')).Trim()
        if ($special -ne '' -and $special -cne 'env-merge') { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ($broken + 'the file "' + $path + '" has the unknown kind "' + $special + '" (this library is older than the package)' + $tail)) }
        $isNew = $false
        $newValue = Get-SwishMapValue $item 'new' $false
        if ($newValue -is [bool]) { $isNew = [bool]$newValue } elseif ([string]$newValue -ieq 'true') { $isNew = $true }
        $delivered = ([string](Get-SwishMapValue $item 'delivered' '')).Trim().ToLowerInvariant()
        $deliveredLf = ([string](Get-SwishMapValue $item 'deliveredLf' '')).Trim().ToLowerInvariant()
        if ($special -eq '') {
            if (-not (Test-SwishHashText $delivered)) { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ($broken + 'the file "' + $path + '" has no valid "delivered" hash' + $tail)) }
            if ($deliveredLf -ne '' -and -not (Test-SwishHashText $deliveredLf)) { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ($broken + 'the file "' + $path + '" has no valid "deliveredLf" hash' + $tail)) }
        } else {
            if ($delivered -ne '' -and -not (Test-SwishHashText $delivered)) { $delivered = '' }
            if ($deliveredLf -ne '' -and -not (Test-SwishHashText $deliveredLf)) { $deliveredLf = '' }
        }
        $accepted = @()
        foreach ($hash in @(Get-SwishMapList $item 'accepted')) {
            $text = ([string]$hash).Trim().ToLowerInvariant()
            if (-not (Test-SwishHashText $text)) { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ($broken + 'the file "' + $path + '" has an "accepted" entry that is not a hash' + $tail)) }
            $accepted += $text
        }
        $acceptedLf = @()
        foreach ($hash in @(Get-SwishMapList $item 'acceptedLf')) {
            $text = ([string]$hash).Trim().ToLowerInvariant()
            if (-not (Test-SwishHashText $text)) { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ($broken + 'the file "' + $path + '" has an "acceptedLf" entry that is not a hash' + $tail)) }
            $acceptedLf += $text
        }
        [void]$files.Add(@{
            Path = $path.Replace('\', '/'); Rel = $rel; New = $isNew; Delivered = $delivered; DeliveredLf = $deliveredLf
            Accepted = $accepted; AcceptedLf = $acceptedLf; Special = $special
        })
    }
    $retire = New-Object System.Collections.ArrayList
    foreach ($item in @(Get-SwishMapList $data 'retire')) {
        $path = [string]$item
        $rel = ConvertTo-SwishRelPath $path
        if ($rel -eq '') { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ($broken + 'the path "' + $path + '" under "retire" is not a plain relative path' + $tail)) }
        $key = $rel.ToLowerInvariant()
        if ($seen.ContainsKey($key)) { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ($broken + 'the file "' + $path + '" is listed twice (to copy and to remove)' + $tail)) }
        $seen[$key] = $true
        [void]$retire.Add(@{ Path = $path.Replace('\', '/'); Rel = $rel })
    }
    $manifest.Files = $files.ToArray()
    $manifest.Retire = $retire.ToArray()
    return $manifest
}

function Get-SwishManifestData {
    # A manifest given as a file path or as the object Read-SwishManifest returned.
    param($Manifest)
    if ($Manifest -is [string]) { return (Read-SwishManifest -Path ([string]$Manifest)) }
    if (($Manifest -is [System.Collections.IDictionary]) -and $Manifest.Contains('Files') -and $Manifest.Contains('Retire')) { return $Manifest }
    throw (New-SwishFailure -Message 'no manifest was given (a file path or the result of Read-SwishManifest)')
}

function Get-SwishManifestId {
    # Spec addendum D8: the identity of a release part - SHA-256 (lower-case hex) over the lines
    # "<path>|<delivered>" of every file of the manifest (path with forward slashes as in the manifest), sorted
    # ordinally, each line ending in LF, UTF-8.
    param($Manifest)
    $data = Get-SwishManifestData $Manifest
    $lines = New-Object 'System.Collections.Generic.List[string]'
    foreach ($file in @($data.Files)) { $lines.Add(([string]$file.Path + '|' + [string]$file.Delivered)) }
    $lines.Sort([System.StringComparer]::Ordinal)
    $sb = New-Object System.Text.StringBuilder
    foreach ($line in $lines) { [void]$sb.Append($line); [void]$sb.Append("`n") }
    return (Get-SwishSha256Bytes -Bytes ((New-Object System.Text.UTF8Encoding -ArgumentList $false).GetBytes($sb.ToString())))
}

function Test-SwishPackage {
    # Before anything is changed: every file of the manifest must be in the package folder and be exactly the
    # file that was built (SHA-256 = "delivered"). A copy over remote desktop that lost or damaged a file must
    # not get as far as the first changed server file.
    param($Manifest, [string]$Package)
    $data = Get-SwishManifestData $Manifest
    $folder = ConvertTo-SwishFullPath $Package
    if ($folder -eq '' -or -not [System.IO.Directory]::Exists($folder)) { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ('the package folder ' + $folder + ' does not exist. Nothing was changed.')) }
    $missing = @()
    $different = @()
    $unreadable = @()
    foreach ($file in @($data.Files)) {
        $source = [System.IO.Path]::Combine($folder, [string]$file.Rel)
        if (-not [System.IO.File]::Exists($source)) { $missing += [string]$file.Path; continue }
        if ([string]$file.Delivered -eq '') { continue }
        $hash = ''
        try { $hash = Get-SwishSha256 -Path $source }
        catch { $unreadable += ([string]$file.Path + ' (' + (Get-SwishErrorInfo $_).Message.TrimEnd('.') + ')'); continue }
        if ($hash -ne [string]$file.Delivered) { $different += [string]$file.Path }
    }
    if ($unreadable.Count -gt 0 -and $missing.Count -eq 0 -and $different.Count -eq 0) {
        # not a damaged copy: another program holds the file(s)
        throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ('the package in ' + $folder + ' could not be checked: ' + $unreadable.Count + ' file(s) could not be read - ' + (@($unreadable | Select-Object -First 3) -join ', ') + '. Close the program that has them open and run it again. Nothing was changed.'))
    }
    foreach ($item in $unreadable) { $different += $item }
    if ($missing.Count -eq 0 -and $different.Count -eq 0) { return }
    $shown = @($missing + $different | Select-Object -First 5)
    throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ('the package in ' + $folder + ' is incomplete or damaged: ' + $missing.Count + ' file(s) missing, ' + $different.Count + ' not as they were built (for example ' + ($shown -join ', ') + '). Copy the deploy folder to the server again. Nothing was changed.'))
}

function Test-SwishRelease {
    # The server-file check: is every file of the release on the server what this release expects?
    # Returns @{ Ok; Conflicts; ToUpdate; Done; New } - Conflicts holds @{ Path; Reason }, the others paths.
    #   equals delivered / deliveredLf       -> Done      (already this release)
    #   equals an accepted / acceptedLf hash -> ToUpdate  (will be replaced)
    #   absent and "new"                     -> New
    #   absent and not "new"                 -> conflict "deleted on the server"
    #   present, "new", no match             -> conflict "exists on the server but was not in the copy this
    #                                           release was made from"
    #   anything else                        -> conflict "changed on the server"
    # The server file's SHA-256 is compared exactly first, then with every CRLF read as LF.
    # Files that are merged instead of copied ("special") are not checked. Changes nothing.
    param($Manifest, [string]$Root = '')
    $data = Get-SwishManifestData $Manifest
    if ($Root -eq '') { $Root = [string](Get-SwishRun).Root }
    $base = ConvertTo-SwishFullPath $Root
    $conflicts = New-Object System.Collections.ArrayList
    $toUpdate = @()
    $done = @()
    $new = @()
    foreach ($file in @($data.Files)) {
        if ([string]$file.Special -ne '') { continue }
        $path = [string]$file.Path
        $target = [System.IO.Path]::Combine($base, [string]$file.Rel)
        if ([System.IO.Directory]::Exists($target)) { [void]$conflicts.Add(@{ Path = $path; Reason = 'is a folder on the server' }); continue }
        if (-not [System.IO.File]::Exists($target)) {
            # FILES-06: a FILE on the server where this file needs a folder - the copy could not create it
            $blocker = ''
            $parent = [System.IO.Path]::GetDirectoryName($target)
            while ($null -ne $parent -and $parent.Length -gt $base.TrimEnd('\').Length) {
                if ([System.IO.File]::Exists($parent)) { $blocker = $parent; break }
                if ([System.IO.Directory]::Exists($parent)) { break }
                $parent = [System.IO.Path]::GetDirectoryName($parent)
            }
            if ($blocker -ne '') {
                $folderName = $blocker.Substring($base.TrimEnd('\').Length).TrimStart('\').Replace('\', '/')
                [void]$conflicts.Add(@{ Path = $path; Reason = ('a file on the server is in the way of the folder ' + $folderName) })
                continue
            }
            if ($file.New) { $new += $path } else { [void]$conflicts.Add(@{ Path = $path; Reason = 'deleted on the server' }) }
            continue
        }
        $hash = ''
        $hashLf = ''
        try {
            $hash = Get-SwishSha256 -Path $target
            if ($hash -eq [string]$file.Delivered) { $done += $path; continue }
            if (@($file.Accepted) -contains $hash) { $toUpdate += $path; continue }
            $hashLf = Get-SwishSha256 -Path $target -NormalizeLf
        } catch {
            [void]$conflicts.Add(@{ Path = $path; Reason = ('could not be read on the server (' + (Get-SwishErrorInfo $_).Message + ')') })
            continue
        }
        if ([string]$file.DeliveredLf -ne '' -and $hashLf -eq [string]$file.DeliveredLf) { $done += $path; continue }
        if (@($file.AcceptedLf) -contains $hashLf) { $toUpdate += $path; continue }
        if ($file.New) { [void]$conflicts.Add(@{ Path = $path; Reason = 'exists on the server but was not in the copy this release was made from' }) }
        else { [void]$conflicts.Add(@{ Path = $path; Reason = 'changed on the server' }) }
    }
    return @{ Ok = ($conflicts.Count -eq 0); Conflicts = $conflicts.ToArray(); ToUpdate = $toUpdate; Done = $done; New = $new }
}

function Write-SwishFileRetry {
    # Write-SwishFileAtomic, tried again twice (1 s apart) when another program has the file open.
    param([string]$Path, [byte[]]$Bytes)
    $attempt = 0
    while ($true) {
        $attempt++
        try { Write-SwishFileAtomic -Path $Path -Bytes $Bytes; return }
        catch {
            if ($attempt -ge 3 -or -not (Test-SwishSharingError $_)) { throw }
            Start-Sleep -Seconds 1
        }
    }
}

function Remove-SwishFileRetry {
    # Remove-SwishFile, tried again twice (1 s apart) when another program has the file open.
    param([string]$Path)
    $attempt = 0
    while ($true) {
        $attempt++
        try { Remove-SwishFile -Path $Path; return }
        catch {
            if ($attempt -ge 3 -or -not (Test-SwishSharingError $_)) { throw }
            Start-Sleep -Seconds 1
        }
    }
}

function Backup-SwishRelease {
    # Before the first file is copied: saves every server file this release will replace, remove or merge into
    # <BackupDir>\files\<path> and writes <BackupDir>\state.json - which files existed (with their SHA-256),
    # which did not (they are deleted again by a restore) and which folders the copy will create.
    # Changes nothing in the app folder. Returns the plan Copy-SwishRelease works from:
    #   @{ BackupDir; Root; Entries = @( @{ Path; Rel; Kind 'replace'|'new'|'retire'|'special'; Existed; Sha256 } );
    #      CreatedDirs; Replace; New; Same; Retire }      (the last four are counts)
    param($Manifest, [string]$Root = '', [string]$BackupDir = '')
    $data = Get-SwishManifestData $Manifest
    if ($Root -eq '') { $Root = [string](Get-SwishRun).Root }
    if ($BackupDir -eq '') { $BackupDir = [string](Get-SwishRun).BackupDir }
    $base = ConvertTo-SwishFullPath $Root
    $store = ConvertTo-SwishFullPath $BackupDir
    if ($store -eq '') { throw (New-SwishFailure -Message 'no backup folder is known for this run') }
    $filesDir = [System.IO.Path]::Combine($store, 'files')
    $entries = New-Object System.Collections.ArrayList
    $createdDirs = @()
    $counts = @{ Replace = 0; New = 0; Same = 0; Retire = 0 }
    $todo = New-Object System.Collections.ArrayList
    $aclLost = @()
    foreach ($file in @($data.Files)) {
        $kind = 'copy'
        if ([string]$file.Special -ne '') { $kind = 'special' }
        [void]$todo.Add(@{ Path = [string]$file.Path; Rel = [string]$file.Rel; Kind = $kind; Delivered = [string]$file.Delivered })
    }
    foreach ($item in @($data.Retire)) { [void]$todo.Add(@{ Path = [string]$item.Path; Rel = [string]$item.Rel; Kind = 'retire'; Delivered = '' }) }
    foreach ($item in $todo) {
        $target = [System.IO.Path]::Combine($base, [string]$item.Rel)
        if ([System.IO.Directory]::Exists($target)) {
            if ($item.Kind -eq 'retire') { Add-SwishNote ('the release retires ' + [string]$item.Path + ', but on the server that is a folder - it was left in place (only files are retired).'); continue }
            throw (New-SwishFailure -Message ($target + ' is a folder on the server, but this release has a file of that name. Nothing was changed.'))
        }
        if (-not [System.IO.File]::Exists($target)) {
            if ($item.Kind -eq 'retire') { continue }
            if ($item.Kind -eq 'special') { [void]$entries.Add(@{ Path = $item.Path; Rel = $item.Rel; Kind = 'special'; Existed = $false; Sha256 = '' }); continue }
            [void]$entries.Add(@{ Path = $item.Path; Rel = $item.Rel; Kind = 'new'; Existed = $false; Sha256 = '' })
            $counts.New++
            # Folders the copy will have to create (so a restore can take them away again when they are empty).
            $parent = [System.IO.Path]::GetDirectoryName([string]$item.Rel)
            while (-not [string]::IsNullOrEmpty($parent)) {
                if ([System.IO.Directory]::Exists([System.IO.Path]::Combine($base, $parent))) { break }
                $known = $false
                foreach ($have in $createdDirs) { if ([string]::Equals($have, $parent, [System.StringComparison]::OrdinalIgnoreCase)) { $known = $true; break } }
                if (-not $known) { $createdDirs += $parent }
                $parent = [System.IO.Path]::GetDirectoryName($parent)
            }
            continue
        }
        $bytes = $null
        try { $bytes = Read-SwishBytes -Path $target }
        catch { throw (New-SwishFailure -Message ('the server file ' + $target + ' could not be read for its backup (' + (Get-SwishErrorInfo $_).Message + '). Nothing was changed.')) }
        $hash = Get-SwishSha256Bytes -Bytes $bytes
        if ($item.Kind -eq 'copy' -and $hash -eq [string]$item.Delivered) { $counts.Same++; continue }
        $copy = [System.IO.Path]::Combine($filesDir, [string]$item.Rel)
        try {
            $folder = [System.IO.Path]::GetDirectoryName($copy)
            if (-not [System.IO.Directory]::Exists($folder)) { [void][System.IO.Directory]::CreateDirectory($folder) }
            [System.IO.File]::WriteAllBytes($copy, $bytes)
            $back = Get-SwishSha256 -Path $copy
            if ($back -ne $hash) { throw (New-Object System.IO.IOException -ArgumentList 'the backup copy read back differs from the file') }
        } catch {
            throw (New-SwishFailure -Message ('the backup of ' + $target + ' could not be written to ' + $copy + ' (' + (Get-SwishErrorInfo $_).Message + '). Nothing was changed.'))
        }
        # the copy gets the permissions of the original (not the wider ones of the backup folder: a locked-down .env
        # must not become readable for every user through its backup)
        try { Copy-SwishFileAccess -From $target -To $copy }
        catch { $aclLost += ([string]$item.Path + ' (' + (Get-SwishErrorInfo $_).Message + ')') }
        $kind = [string]$item.Kind
        if ($kind -eq 'copy') { $kind = 'replace'; $counts.Replace++ }
        elseif ($kind -eq 'retire') { $counts.Retire++ }
        [void]$entries.Add(@{ Path = $item.Path; Rel = $item.Rel; Kind = $kind; Existed = $true; Sha256 = $hash })
    }
    if ($aclLost.Count -gt 0) {
        Add-SwishNote -Warning ('the backup copies of ' + (@($aclLost | Select-Object -First 5) -join ', ') + ' could not be given the permissions of their originals: they have those of the backup folder ' + $filesDir + '. Check who may read that folder.')
    }
    # state.json goes to disk before the first release file is copied.
    $stateFiles = New-Object System.Collections.ArrayList
    foreach ($entry in $entries) {
        $one = New-Object System.Collections.Specialized.OrderedDictionary
        $one['path'] = [string]$entry.Path
        $one['kind'] = [string]$entry.Kind
        $one['existed'] = [bool]$entry.Existed
        $one['sha256'] = [string]$entry.Sha256
        [void]$stateFiles.Add($one)
    }
    $dirList = @()
    foreach ($dir in $createdDirs) { $dirList += $dir.Replace('\', '/') }
    $state = New-Object System.Collections.Specialized.OrderedDictionary
    $state['version'] = 1
    $state['code'] = [string]$data.Code
    $state['root'] = $base
    $state['createdAt'] = Format-SwishStamp -When (Get-Date)
    $state['files'] = $stateFiles.ToArray()
    $state['createdDirs'] = $dirList
    try {
        if (-not [System.IO.Directory]::Exists($store)) { [void][System.IO.Directory]::CreateDirectory($store) }
        $json = ConvertTo-SwishJson $state
        Write-SwishFileAtomic -Path ([System.IO.Path]::Combine($store, 'state.json')) -Bytes ((New-Object System.Text.UTF8Encoding -ArgumentList $false).GetBytes($json))
    } catch {
        throw (New-SwishFailure -Message ('the backup list ' + [System.IO.Path]::Combine($store, 'state.json') + ' could not be written (' + (Get-SwishErrorInfo $_).Message + '). Nothing was changed.'))
    }
    return @{
        BackupDir = $store; Root = $base; Entries = $entries.ToArray(); CreatedDirs = $createdDirs
        Replace = $counts.Replace; New = $counts.New; Same = $counts.Same; Retire = $counts.Retire
    }
}

function Copy-SwishRelease {
    # Copies the release files from the package into the app folder, file by file (folders are created), and
    # reads every copied file back: its SHA-256 must be the "delivered" hash of the manifest. A file that is
    # already the delivered one is not written again. Merged ("special") files are skipped. Files under
    # "retire" are deleted. A write is tried again twice when another program has the file open.
    # -Plan (from Backup-SwishRelease): a file that is not what was backed up a moment ago is never overwritten.
    # Returns @{ Copied; Same; Retired }. Any problem is a failure; the caller restores.
    param($Manifest, [string]$Package, [string]$Root = '', $Plan = $null)
    $data = Get-SwishManifestData $Manifest
    if ($Root -eq '') { $Root = [string](Get-SwishRun).Root }
    $base = ConvertTo-SwishFullPath $Root
    $folder = ConvertTo-SwishFullPath $Package
    $planned = @{}
    if ($null -ne $Plan) { foreach ($entry in @($Plan.Entries)) { $planned[([string]$entry.Rel).ToLowerInvariant()] = $entry } }
    $result = @{ Copied = 0; Same = 0; Retired = 0 }
    foreach ($file in @($data.Files)) {
        if ([string]$file.Special -ne '') { continue }
        $rel = [string]$file.Rel
        $target = [System.IO.Path]::Combine($base, $rel)
        $source = [System.IO.Path]::Combine($folder, $rel)
        $delivered = [string]$file.Delivered
        $exists = [System.IO.File]::Exists($target)
        if ($exists) {
            $current = Get-SwishSha256 -Path $target
            if ($current -eq $delivered) { $result.Same++; continue }
            if ($null -ne $Plan) {
                $entry = $null
                if ($planned.ContainsKey($rel.ToLowerInvariant())) { $entry = $planned[$rel.ToLowerInvariant()] }
                if ($null -eq $entry -or -not $entry.Existed -or [string]$entry.Sha256 -ne $current) {
                    throw (New-SwishFailure -Message ('the server file ' + $target + ' changed while the deploy was running (it is not the file that was backed up a moment ago). It was not overwritten'))
                }
            }
        }
        $bytes = $null
        try { $bytes = Read-SwishBytes -Path $source }
        catch { throw (New-SwishFailure -Message ('the package file ' + $source + ' could not be read (' + (Get-SwishErrorInfo $_).Message + ')')) }
        if ((Get-SwishSha256Bytes -Bytes $bytes) -ne $delivered) { throw (New-SwishFailure -Message ('the package file ' + $source + ' is not the file this release was built with (the copy of the deploy folder is damaged)')) }
        if ($null -ne $script:Swish) { $script:Swish.FilesCopyBegun = $true; $script:Swish.ChangedSinceStart = $true }
        try {
            $parent = [System.IO.Path]::GetDirectoryName($target)
            if (-not [System.IO.Directory]::Exists($parent)) { [void][System.IO.Directory]::CreateDirectory($parent) }
            Write-SwishFileRetry -Path $target -Bytes $bytes
        } catch {
            throw (New-SwishFailure -Message ('could not write ' + $target + ' (' + (Get-SwishErrorInfo $_).Message + ')'))
        }
        $back = ''
        try { $back = Get-SwishSha256 -Path $target } catch { $back = '' }
        if ($back -ne $delivered) { throw (New-SwishFailure -Message ('the copied file ' + $target + ' read back differs from the file of this release')) }
        $result.Copied++
    }
    foreach ($item in @($data.Retire)) {
        $rel = [string]$item.Rel
        $target = [System.IO.Path]::Combine($base, $rel)
        if (-not [System.IO.File]::Exists($target)) { continue }
        if ($null -ne $Plan) {
            $entry = $null
            if ($planned.ContainsKey($rel.ToLowerInvariant())) { $entry = $planned[$rel.ToLowerInvariant()] }
            if ($null -eq $entry -or -not $entry.Existed -or [string]$entry.Sha256 -ne (Get-SwishSha256 -Path $target)) {
                throw (New-SwishFailure -Message ('the server file ' + $target + ' changed while the deploy was running. It was not removed'))
            }
        }
        if ($null -ne $script:Swish) { $script:Swish.FilesCopyBegun = $true; $script:Swish.ChangedSinceStart = $true }
        try { Remove-SwishFileRetry -Path $target }
        catch { throw (New-SwishFailure -Message ('could not remove ' + $target + ' (' + (Get-SwishErrorInfo $_).Message + ')')) }
        $result.Retired++
    }
    return $result
}

function Register-SwishSpecialWrite {
    # Spec addendum D7: a recipe that writes a merged ("special") file of the release itself (the hub's .env)
    # calls this right after EACH write of it:
    #     Register-SwishSpecialWrite -Rel '.env' -Sha256 <SHA-256 of the bytes written, lower-case hex>
    # The roll-back (R1) puts a special file back ONLY when this run registered a write of it AND the file is still
    # exactly what was registered last. Changed after that (the running app rewrote it itself): left as it is, with
    # a WARNING. Never registered: never touched (it is backed up all the same) - so a change the running app makes
    # while a deploy fails is never undone. The write is also noted ("written") in the run's state.json.
    # Returns $true when the write is recorded, $false (with a log line) when the release copied by this run has no
    # such special file (a standalone run has none). A hash that is not 64 hex characters is an error in the recipe.
    param([string]$Rel = '', [string]$Sha256 = '')
    $run = Get-SwishRun
    $hash = ([string]$Sha256).Trim().ToLowerInvariant()
    if ($hash -notmatch '^[0-9a-f]{64}\z') { throw (New-SwishFailure -Message ('Register-SwishSpecialWrite: "' + (ConvertTo-SwishSafeText -Text ([string]$Sha256) -Max 80) + '" is not a SHA-256 in hex (an error in the recipe)')) }
    $relPath = ConvertTo-SwishRelPath $Rel
    if ($relPath -eq '') { throw (New-SwishFailure -Message ('Register-SwishSpecialWrite: "' + (ConvertTo-SwishSafeText -Text ([string]$Rel) -Max 120) + '" is not a plain relative path of the release (an error in the recipe)')) }
    $entry = $null
    if ($null -ne $run.Plan) {
        foreach ($one in @($run.Plan.Entries)) {
            if ([string]$one.Kind -eq 'special' -and [string]::Equals([string]$one.Rel, $relPath, [System.StringComparison]::OrdinalIgnoreCase)) { $entry = $one; break }
        }
    }
    if ($null -eq $entry) {
        Write-SwishLine ('   (' + $relPath + ' is not a merged ("special") file of a release copied by this run - its write is not recorded)')
        return $false
    }
    $run.SpecialWrites[([string]$entry.Rel).ToUpperInvariant()] = $hash
    $stateFile = [System.IO.Path]::Combine([string]$run.Plan.BackupDir, 'state.json')
    try {
        $state = Read-SwishJsonFile -Path $stateFile
        foreach ($item in @(Get-SwishMapList $state 'files')) {
            if (-not ($item -is [System.Collections.IDictionary])) { continue }
            if ([string](Get-SwishMapValue $item 'kind' '') -ne 'special') { continue }
            if (-not [string]::Equals((ConvertTo-SwishRelPath ([string](Get-SwishMapValue $item 'path' ''))), $relPath, [System.StringComparison]::OrdinalIgnoreCase)) { continue }
            $item['written'] = $hash
        }
        Write-SwishFileAtomic -Path $stateFile -Bytes ((New-Object System.Text.UTF8Encoding -ArgumentList $false).GetBytes((ConvertTo-SwishJson $state)))
    } catch {
        Write-SwishLine ('   (the backup list ' + $stateFile + ' could not note the write of ' + $relPath + ': ' + (Get-SwishErrorInfo $_).Message + ' - this run knows it all the same)')
    }
    return $true
}

function Get-SwishSpecialWrite {
    # The SHA-256 this run registered last for a special file (Register-SwishSpecialWrite), '' when none.
    param([string]$Rel)
    $run = $script:Swish
    if ($null -eq $run -or -not ($run -is [System.Collections.IDictionary]) -or -not $run.Contains('SpecialWrites')) { return '' }
    $key = ([string]$Rel).ToUpperInvariant()
    if ($run.SpecialWrites.ContainsKey($key)) { return [string]$run.SpecialWrites[$key] }
    return ''
}

function Copy-SwishFileAccess {
    # Gives the file -To exactly the access rules -From has (its explicit and its inherited ones, as explicit rules)
    # and turns inheritance off for it, so that it does not get the rules of its own folder. Throws on failure.
    param([string]$From, [string]$To)
    $source = [System.IO.File]::GetAccessControl($From, [System.Security.AccessControl.AccessControlSections]::Access)
    $target = New-Object System.Security.AccessControl.FileSecurity
    $target.SetAccessRuleProtection($true, $false)
    foreach ($rule in @($source.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))) {
        $target.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule -ArgumentList $rule.IdentityReference, $rule.FileSystemRights, $rule.AccessControlType))
    }
    [System.IO.File]::SetAccessControl($To, $target)
}

function Test-SwishSpecialChanged {
    # True when a merged ("special", spec addendum D7) file that THIS run registered a write of
    # (Register-SwishSpecialWrite) is no longer what it was when it was backed up: changed, created (it did not
    # exist) or deleted. A special file this run never registered does not count: whatever changed it (the running
    # app itself) is not this deploy's change and is never put back.
    $run = $script:Swish
    if ($null -eq $run -or $null -eq $run.Plan) { return $false }
    foreach ($entry in @($run.Plan.Entries)) {
        if ([string]$entry.Kind -ne 'special') { continue }
        if ((Get-SwishSpecialWrite -Rel ([string]$entry.Rel)) -eq '') { continue }
        $target = [System.IO.Path]::Combine([string]$run.Plan.Root, [string]$entry.Rel)
        try {
            if ($entry.Existed) {
                if (-not [System.IO.File]::Exists($target)) { return $true }
                if ((Get-SwishSha256 -Path $target) -ne [string]$entry.Sha256) { return $true }
            } elseif ([System.IO.File]::Exists($target)) { return $true }
        } catch { return $true }
    }
    return $false
}

function Restore-SwishRelease {
    # Puts the app folder back to what <BackupDir>\state.json describes: every saved file is copied back (only
    # when it is not already the saved content), files that did not exist are deleted, folders the copy created
    # are removed when they are empty. Each action stands alone: one that fails is reported and the rest goes
    # on. Returns $true only when a last pass over ALL files found every one of them as it was before.
    # A merged ("special") file is put back only when this run registered a write of it (Register-SwishSpecialWrite;
    # also noted as "written" in state.json) and it is still exactly that write; one never registered is not
    # touched and not checked; one changed after the registered write is left as it is (WARNING, $false).
    param([string]$Root = '', [string]$BackupDir = '')
    if ($Root -eq '') { $Root = [string](Get-SwishRun).Root }
    if ($BackupDir -eq '') { $BackupDir = [string](Get-SwishRun).BackupDir }
    $base = ConvertTo-SwishFullPath $Root
    $store = ConvertTo-SwishFullPath $BackupDir
    $stateFile = [System.IO.Path]::Combine($store, 'state.json')
    $state = $null
    try { $state = Read-SwishJsonFile -Path $stateFile }
    catch {
        Add-SwishNote -Warning ('the release files could not be put back: the backup list ' + $stateFile + ' could not be read (' + (Get-SwishErrorInfo $_).Message + ').')
        return $false
    }
    $restored = 0
    $removed = 0
    $entries = New-Object System.Collections.ArrayList
    foreach ($item in @(Get-SwishMapList $state 'files')) {
        if (-not ($item -is [System.Collections.IDictionary])) { continue }
        $path = [string](Get-SwishMapValue $item 'path' '')
        $rel = ConvertTo-SwishRelPath $path
        if ($rel -eq '') { continue }
        $existed = $false
        $flag = Get-SwishMapValue $item 'existed' $false
        if ($flag -is [bool]) { $existed = [bool]$flag }
        $kind = [string](Get-SwishMapValue $item 'kind' '')
        $written = ''
        if ($kind -eq 'special') {
            $written = Get-SwishSpecialWrite -Rel $rel
            if ($written -eq '') { $written = ([string](Get-SwishMapValue $item 'written' '')).Trim().ToLowerInvariant() }
            if ($written -eq '') { continue }          # never written by this run: never touched
        }
        [void]$entries.Add(@{ Path = $path; Rel = $rel; Existed = $existed; Sha256 = ([string](Get-SwishMapValue $item 'sha256' '')).ToLowerInvariant(); Kind = $kind; Written = $written })
    }
    $leftAlone = @()
    foreach ($entry in @($entries.ToArray())) {
        if ([string]$entry.Kind -ne 'special') { continue }
        $target = [System.IO.Path]::Combine($base, [string]$entry.Rel)
        $now = ''
        try { if ([System.IO.File]::Exists($target)) { $now = Get-SwishSha256 -Path $target } else { $now = 'gone' } } catch { $now = 'unreadable' }
        $before = 'gone'
        if ($entry.Existed) { $before = [string]$entry.Sha256 }
        if ($now -eq [string]$entry.Written -or $now -eq $before) { continue }
        # changed after this run wrote it - by the running app itself: its change is not undone
        $leftAlone += [string]$entry.Path
        $entries.Remove($entry)
    }
    foreach ($entry in $entries) {
        $target = [System.IO.Path]::Combine($base, [string]$entry.Rel)
        try {
            if ($entry.Existed) {
                # a file that cannot even be read now is written all the same (the write is retried too)
                $same = $false
                try { $same = ([System.IO.File]::Exists($target) -and (Get-SwishSha256 -Path $target) -eq [string]$entry.Sha256) } catch { $same = $false }
                if ($same) { continue }
                $copy = [System.IO.Path]::Combine([System.IO.Path]::Combine($store, 'files'), [string]$entry.Rel)
                $bytes = Read-SwishBytes -Path $copy
                if ((Get-SwishSha256Bytes -Bytes $bytes) -ne [string]$entry.Sha256) { throw (New-Object System.IO.IOException -ArgumentList 'its backup copy is damaged') }
                $parent = [System.IO.Path]::GetDirectoryName($target)
                if (-not [System.IO.Directory]::Exists($parent)) { [void][System.IO.Directory]::CreateDirectory($parent) }
                Write-SwishFileRetry -Path $target -Bytes $bytes
                $restored++
            } else {
                if ([System.IO.File]::Exists($target)) { Remove-SwishFileRetry -Path $target; $removed++ }
            }
        } catch { }       # the last pass below reports every file that is not back
    }
    $dirs = @()
    foreach ($dir in @(Get-SwishMapList $state 'createdDirs')) {
        $rel = ConvertTo-SwishRelPath ([string]$dir)
        if ($rel -ne '') { $dirs += $rel }
    }
    foreach ($rel in @($dirs | Sort-Object -Property Length -Descending)) {
        $folder = [System.IO.Path]::Combine($base, $rel)
        try {
            if ([System.IO.Directory]::Exists($folder) -and @([System.IO.Directory]::GetFileSystemEntries($folder)).Count -eq 0) { [System.IO.Directory]::Delete($folder, $false) }
        } catch { }
    }
    # The last pass: the real state of every file decides.
    $bad = @()
    foreach ($entry in $entries) {
        $target = [System.IO.Path]::Combine($base, [string]$entry.Rel)
        $good = $false
        try {
            if ($entry.Existed) { $good = ([System.IO.File]::Exists($target) -and (Get-SwishSha256 -Path $target) -eq [string]$entry.Sha256) }
            else { $good = (-not [System.IO.File]::Exists($target)) }
        } catch { $good = $false }
        if (-not $good) { $bad += [string]$entry.Path }
    }
    foreach ($path in $leftAlone) {
        Add-SwishNote -Warning ('the merged file ' + $path + ' was changed again after this deploy wrote it (by the running app itself) and was left as it is - its change is not undone. Check that file: its copy of before this deploy is in ' + [System.IO.Path]::Combine($store, 'files') + '.')
    }
    if ($bad.Count -eq 0 -and $leftAlone.Count -eq 0) {
        Write-SwishLine ('   OK - the files of before this deploy are back (' + $restored + ' put back, ' + $removed + ' new file(s) removed).')
        return $true
    }
    if ($bad.Count -eq 0) {
        Write-SwishLine ('   The other files of before this deploy are back (' + $restored + ' put back, ' + $removed + ' new file(s) removed).')
        return $false
    }
    $shown = @($bad | Select-Object -First 8)
    $more = ''
    if ($bad.Count -gt $shown.Count) { $more = ' and ' + ($bad.Count - $shown.Count) + ' more' }
    Add-SwishNote -Warning ([string]$bad.Count + ' file(s) could not be put back to their previous content: ' + ($shown -join ', ') + $more + '. Their copies of before this deploy are in ' + [System.IO.Path]::Combine($store, 'files') + '.')
    return $false
}

# ---------------------------------------------------------------------------------------------------------------------
#  Builds: save / restore the previous build output, move a folder aside, packages, "was it really built"
# ---------------------------------------------------------------------------------------------------------------------

function Test-SwishReparsePoint {
    # True for a junction or a link (its content belongs to another folder and is never walked or deleted).
    param([string]$Path)
    try { return (([int][System.IO.File]::GetAttributes($Path) -band [int][System.IO.FileAttributes]::ReparsePoint) -ne 0) } catch { return $false }
}

function Get-SwishLinkInfo {
    # What a junction or symbolic link is: @{ Kind = 'Junction' | 'SymbolicLink' | '' (another kind of reparse
    # point); Target }. Throws when it cannot be read (a path that is too long, no right to read it).
    param([string]$Path)
    $info = @{ Kind = ''; Target = '' }
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    $kind = $item.PSObject.Properties['LinkType']
    if ($null -ne $kind -and $null -ne $kind.Value) { $info.Kind = [string]$kind.Value }
    if ($info.Kind -ne 'Junction' -and $info.Kind -ne 'SymbolicLink') { $info.Kind = ''; return $info }
    $target = $item.PSObject.Properties['Target']
    if ($null -ne $target -and $null -ne $target.Value) {
        foreach ($text in @($target.Value)) { if ($null -ne $text -and [string]$text -ne '') { $info.Target = [string]$text; break } }
    }
    return $info
}

function Get-SwishTreeLinks {
    # Every junction and symbolic link below a folder (never followed): a list of @{ Rel; Kind; Target; IsDir }.
    # Folders whose NAME is in -ExcludeDirs are left out at any depth (robocopy /XD leaves them alone too). A file
    # that is another kind of reparse point (not a link) is an ordinary file here. Throws when a link cannot be
    # read, or when a FOLDER is a reparse point of another kind (it cannot be made again).
    param([string]$Path, [string[]]$ExcludeDirs = @())
    $links = New-Object System.Collections.ArrayList
    if (-not [System.IO.Directory]::Exists($Path)) { return @() }
    $root = $Path.TrimEnd('\')
    $stack = New-Object System.Collections.Stack
    $stack.Push($root)
    while ($stack.Count -gt 0) {
        $dir = New-Object System.IO.DirectoryInfo -ArgumentList ([string]$stack.Pop())
        foreach ($file in $dir.GetFiles()) {
            if (([int]$file.Attributes -band [int][System.IO.FileAttributes]::ReparsePoint) -eq 0) { continue }
            $link = Get-SwishLinkInfo -Path $file.FullName
            if ($link.Kind -eq '') { continue }
            [void]$links.Add(@{ Rel = $file.FullName.Substring($root.Length + 1); Kind = $link.Kind; Target = $link.Target; IsDir = $false })
        }
        foreach ($sub in $dir.GetDirectories()) {
            $skip = Test-SwishExcludedName -Name $sub.Name -Patterns $ExcludeDirs
            if ($skip) { continue }
            if (([int]$sub.Attributes -band [int][System.IO.FileAttributes]::ReparsePoint) -ne 0) {
                $link = Get-SwishLinkInfo -Path $sub.FullName
                if ($link.Kind -eq '' -or $link.Target -eq '') { throw (New-Object System.IO.IOException -ArgumentList ($sub.FullName + ' is a reparse point of a kind that cannot be made again (not a junction or a symbolic link)')) }
                [void]$links.Add(@{ Rel = $sub.FullName.Substring($root.Length + 1); Kind = $link.Kind; Target = $link.Target; IsDir = $true })
                continue
            }
            $stack.Push($sub.FullName)
        }
    }
    return @($links.ToArray())
}

function Remove-SwishTreeLinks {
    # Takes every junction and symbolic link below a folder away AS A LINK (what it points to is never touched),
    # so that a mirror or a delete of the folder cannot reach into another folder. Folders whose NAME is in
    # -ExcludeDirs are left alone. Throws when one is still there afterwards.
    param([string]$Path, [string[]]$ExcludeDirs = @())
    if (-not [System.IO.Directory]::Exists($Path)) { return }
    $root = $Path.TrimEnd('\')
    for ($round = 1; $round -le 2; $round++) {
        $left = @()
        $stack = New-Object System.Collections.Stack
        $stack.Push($root)
        while ($stack.Count -gt 0) {
            $dir = New-Object System.IO.DirectoryInfo -ArgumentList ([string]$stack.Pop())
            foreach ($file in $dir.GetFiles()) {
                if (([int]$file.Attributes -band [int][System.IO.FileAttributes]::ReparsePoint) -eq 0) { continue }
                $link = $null
                try { $link = Get-SwishLinkInfo -Path $file.FullName } catch { $link = @{ Kind = 'unknown' } }
                if ($link.Kind -eq '') { continue }
                if ($round -eq 1) { try { [System.IO.File]::Delete($file.FullName) } catch { } }
                if ([System.IO.File]::Exists($file.FullName)) { $left += $file.FullName }
            }
            foreach ($sub in $dir.GetDirectories()) {
                $skip = Test-SwishExcludedName -Name $sub.Name -Patterns $ExcludeDirs
                if ($skip) { continue }
                if (([int]$sub.Attributes -band [int][System.IO.FileAttributes]::ReparsePoint) -ne 0) {
                    if ($round -eq 1) { try { [System.IO.Directory]::Delete($sub.FullName, $false) } catch { } }
                    if ([System.IO.Directory]::Exists($sub.FullName)) { $left += $sub.FullName }
                    continue
                }
                $stack.Push($sub.FullName)
            }
        }
        if ($left.Count -eq 0) { return }
        if ($round -eq 2) {
            throw (New-Object System.IO.IOException -ArgumentList ('the link ' + $left[0] + ' inside it could not be taken away (it was left as it is, and so was what it points to)'))
        }
    }
}

function New-SwishLink {
    # Makes a junction (mklink /J) or a symbolic link (mklink /D for a folder, mklink for a file) at -Path that
    # points to -Target. Both paths reach cmd.exe in environment variables, so no character in them is ever read
    # as a command. Throws when the link is not there afterwards, pointing to -Target.
    param([string]$Path, [string]$Kind, [string]$Target, [bool]$IsDir = $true)
    $switch = '/J '
    if ($Kind -eq 'SymbolicLink') { if ($IsDir) { $switch = '/D ' } else { $switch = '' } }
    elseif ($Kind -ne 'Junction') { throw (New-Object System.IO.IOException -ArgumentList ('a link of the kind "' + $Kind + '" cannot be made')) }
    $parent = [System.IO.Path]::GetDirectoryName($Path)
    if (-not [System.IO.Directory]::Exists($parent)) { [void][System.IO.Directory]::CreateDirectory($parent) }
    $result = Invoke-SwishCapture -FilePath (Get-SwishCmdExe) -Arguments ('/d /v:off /c mklink ' + $switch + '"%SWISH_LINK_PATH%" "%SWISH_LINK_TARGET%"') -TimeoutSec 60 -Environment @{ SWISH_LINK_PATH = $Path; SWISH_LINK_TARGET = $Target }
    $made = $null
    try { if (Test-SwishReparsePoint $Path) { $made = Get-SwishLinkInfo -Path $Path } } catch { $made = $null }
    if ($null -eq $made -or $made.Kind -ne $Kind -or -not [string]::Equals([string]$made.Target, $Target, [System.StringComparison]::OrdinalIgnoreCase)) {
        $why = ConvertTo-SwishOneLine (([string]$result.StdErr + ' ' + [string]$result.StdOut).Trim())
        if ($why -eq '') { $why = 'mklink exit code ' + $result.ExitCode }
        throw (New-Object System.IO.IOException -ArgumentList ('the ' + $Kind.ToLowerInvariant() + ' ' + $Path + ' -> ' + $Target + ' could not be made (' + $why + ')'))
    }
}

function Restore-SwishTreeLinks {
    # Makes the links -Links (from Get-SwishTreeLinks) again below the folder -Path. A link that is already
    # there with the same kind and target is left as it is. Returns one text per link that could not be made
    # (none = every link is back).
    param([string]$Path, [object[]]$Links = @())
    $problems = @()
    foreach ($link in @($Links)) {
        if ($null -eq $link) { continue }
        $full = [System.IO.Path]::Combine($Path.TrimEnd('\'), [string]$link.Rel)
        try {
            if (Test-SwishReparsePoint $full) {
                $now = Get-SwishLinkInfo -Path $full
                if ($now.Kind -eq [string]$link.Kind -and [string]::Equals([string]$now.Target, [string]$link.Target, [System.StringComparison]::OrdinalIgnoreCase)) { continue }
                throw (New-Object System.IO.IOException -ArgumentList ('another link is in its place (to ' + $now.Target + ')'))
            }
            if ([System.IO.Directory]::Exists($full) -or [System.IO.File]::Exists($full)) { throw (New-Object System.IO.IOException -ArgumentList 'a file or folder is in its place') }
            New-SwishLink -Path $full -Kind ([string]$link.Kind) -Target ([string]$link.Target) -IsDir ([bool]$link.IsDir)
        } catch {
            $problems += ($full + ' -> ' + [string]$link.Target + ': ' + (Get-SwishErrorInfo $_).Message)
        }
    }
    return $problems
}

function Get-SwishTreeInfo {
    # How many files a folder holds and their total size: @{ Files; Bytes }. Junctions and links are not
    # followed or counted; folders whose NAME is in -ExcludeDirs are left out at any depth.
    param([string]$Path, [string[]]$ExcludeDirs = @())
    $info = @{ Files = 0; Bytes = [long]0 }
    if (-not [System.IO.Directory]::Exists($Path)) { return $info }
    $stack = New-Object System.Collections.Stack
    $stack.Push($Path)
    while ($stack.Count -gt 0) {
        $dir = New-Object System.IO.DirectoryInfo -ArgumentList ([string]$stack.Pop())
        foreach ($file in $dir.GetFiles()) {
            if (([int]$file.Attributes -band [int][System.IO.FileAttributes]::ReparsePoint) -ne 0) { continue }
            $info.Files = [int]$info.Files + 1
            $info.Bytes = [long]$info.Bytes + [long]$file.Length
        }
        foreach ($sub in $dir.GetDirectories()) {
            if (([int]$sub.Attributes -band [int][System.IO.FileAttributes]::ReparsePoint) -ne 0) { continue }
            $skip = Test-SwishExcludedName -Name $sub.Name -Patterns $ExcludeDirs
            if (-not $skip) { $stack.Push($sub.FullName) }
        }
    }
    return $info
}

function Get-SwishTreeGap {
    # '' when two Get-SwishTreeInfo results agree; else what differs ('3 of 4 files', or the total size when the
    # number of files is the same).
    param($Have, $Want)
    if ([int]$Have.Files -ne [int]$Want.Files) { return ([string]$Have.Files + ' of ' + [string]$Want.Files + ' files') }
    if ([long]$Have.Bytes -ne [long]$Want.Bytes) { return ('all ' + [string]$Want.Files + ' files are there, but they hold ' + [string]$Have.Bytes + ' bytes instead of ' + [string]$Want.Bytes) }
    return ''
}

function Format-SwishSize {
    # A size in megabytes with one decimal ("12.3 MB"), the same on every culture.
    param([long]$Bytes)
    $mb = [Math]::Round(([double]$Bytes / 1048576), 1)
    return ($mb.ToString($script:SwishInvariant) + ' MB')
}

function Get-SwishFreeSpace {
    # Free bytes on the drive of a path; -1 when it cannot be told (a network path).
    param([string]$Path)
    try {
        $root = [System.IO.Path]::GetPathRoot($Path)
        if ([string]::IsNullOrEmpty($root)) { return [long]-1 }
        if ($root.StartsWith('\\', [System.StringComparison]::Ordinal)) { return [long]-1 }
        return [long](New-Object System.IO.DriveInfo -ArgumentList $root).AvailableFreeSpace
    } catch { return [long]-1 }
}

function Test-SwishExcludedName {
    # True when a folder name matches one of the /XD names (letter case ignored; * and ? as robocopy reads them).
    param([string]$Name, [string[]]$Patterns = @())
    foreach ($pattern in @($Patterns)) {
        $text = [string]$pattern
        if ($text -eq '') { continue }
        if ([string]::Equals($text, $Name, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
        if ($text.IndexOfAny([char[]]@('*', '?')) -ge 0) {
            $regex = '^' + [regex]::Escape($text).Replace('\*', '.*').Replace('\?', '.') + '\z'
            if ([regex]::IsMatch($Name, $regex, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)) { return $true }
        }
    }
    return $false
}

function Invoke-SwishRobocopy {
    # robocopy.exe "<source>" "<destination>" <switches>, quiet: @{ Ok; ExitCode; Detail }.
    # robocopy's exit codes 0-7 mean success; 8 and above, a negative code or a time-out are failures.
    # Junctions are never followed (/XJ). -ExcludeDirs: folder names left alone on both sides (/XD).
    # /XJ does not protect a junction or folder link that is already in the DESTINATION: a purge (/MIR, /PURGE)
    # deletes everything inside what it points to, and naming it in /XD by its full path does not stop that
    # (tested). Only a folder NAME in /XD protects it - when no folder above it is deleted as "extra" first. So
    # with /MIR or /PURGE a destination that holds a link the purge could reach, that cannot be looked through
    # or that is itself a link is refused: nothing is copied (a failure that says why).
    param([string]$Source, [string]$Destination, [string]$Switches = '/MIR', [string[]]$ExcludeDirs = @(), [int]$TimeoutSec = 3600)
    Assert-SwishMayChange -Command 'Invoke-SwishRobocopy'
    $answer = @{ Ok = $false; ExitCode = -1; Detail = '' }
    $robocopy = Resolve-SwishTool -Name 'robocopy.exe'
    $arguments = '"' + $Source.TrimEnd('\') + '" "' + $Destination.TrimEnd('\') + '" ' + $Switches + ' /R:2 /W:2 /NFL /NDL /NJH /NJS /NP /XJ'
    $names = @()
    $plainNames = @()
    foreach ($name in @($ExcludeDirs)) {
        $text = ([string]$name).Trim().Trim([char]34).TrimEnd('\')
        if ($text -ne '') { $names += ('"' + $text + '"'); $plainNames += $text }
    }
    if ((' ' + $Switches + ' ') -match '(?i)\s/(MIR|PURGE)\s' -and [System.IO.Directory]::Exists($Destination)) {
        if (Test-SwishReparsePoint $Destination) {
            $answer.Detail = 'nothing was copied: ' + $Destination + ' is a junction or link, and a mirror into it would change the folder it points to'
            return $answer
        }
        $sourceRoot = $Source.TrimEnd('\')
        $destinationRoot = $Destination.TrimEnd('\')
        $danger = ''
        try {
            $stack = New-Object System.Collections.Stack
            $stack.Push($destinationRoot)
            while ($stack.Count -gt 0 -and $danger -eq '') {
                foreach ($sub in (New-Object System.IO.DirectoryInfo -ArgumentList ([string]$stack.Pop())).GetDirectories()) {
                    if (([int]$sub.Attributes -band [int][System.IO.FileAttributes]::ReparsePoint) -eq 0) { $stack.Push($sub.FullName); continue }
                    # Safe only below (or at) a folder named in -ExcludeDirs that is reached through folders that are
                    # plain folders in the source too (robocopy skips such a folder whole).
                    $parts = $sub.FullName.Substring($destinationRoot.Length + 1).Split([char]92)
                    $walk = $sourceRoot
                    $safe = $false
                    for ($i = 0; $i -lt $parts.Length; $i++) {
                        if (Test-SwishExcludedName -Name $parts[$i] -Patterns $plainNames) { $safe = $true; break }
                        if ($i -eq $parts.Length - 1) { break }
                        $walk = [System.IO.Path]::Combine($walk, $parts[$i])
                        if (-not [System.IO.Directory]::Exists($walk) -or (Test-SwishReparsePoint $walk)) { break }
                    }
                    if (-not $safe) { $danger = $sub.FullName; break }
                }
            }
        } catch {
            $answer.Detail = 'nothing was copied: ' + $Destination + ' could not be looked through for junctions and links (' + (Get-SwishErrorInfo $_).Message + ')'
            return $answer
        }
        if ($danger -ne '') {
            $answer.Detail = 'nothing was copied: ' + $danger + ' is a junction or link, and the mirror would delete everything inside what it points to'
            return $answer
        }
    }
    if ($names.Count -gt 0) { $arguments = $arguments + ' /XD ' + ($names -join ' ') }
    $result = Invoke-SwishCapture -FilePath $robocopy -Arguments $arguments -TimeoutSec $TimeoutSec
    $answer.ExitCode = [int]$result.ExitCode
    if ($result.TimedOut) { $answer.Detail = 'it did not finish within ' + (Format-SwishDuration $TimeoutSec); return $answer }
    if ($answer.ExitCode -ge 0 -and $answer.ExitCode -lt 8) { $answer.Ok = $true; return $answer }
    $lines = @()
    foreach ($part in (([string]$result.StdOut + "`n" + [string]$result.StdErr) -split "`r?`n")) {
        $text = $part.Trim()
        if ($text -ne '' -and $text -notmatch '^-+$') { $lines += $text }
    }
    $answer.Detail = ConvertTo-SwishOneLine ((@($lines | Select-Object -First 3)) -join ' ')
    if ($answer.Detail.Length -gt 300) { $answer.Detail = $answer.Detail.Substring(0, 300) + ' ...' }
    return $answer
}

function Remove-SwishTree {
    # Deletes a folder with everything in it. A junction or link inside is taken away as a link: what it points
    # to is never touched. Read-only files and very long paths are dealt with. Throws when the folder is still
    # there at the end (a program has a file inside it open).
    param([string]$Path)
    Assert-SwishMayChange -Command 'Remove-SwishTree'
    if (-not [System.IO.Directory]::Exists($Path)) {
        if ([System.IO.File]::Exists($Path)) { Remove-SwishFile -Path $Path }
        return
    }
    if (Test-SwishReparsePoint $Path) { [System.IO.Directory]::Delete($Path, $false); return }
    try { [System.IO.Directory]::Delete($Path, $true) } catch { }
    if (-not [System.IO.Directory]::Exists($Path)) { return }
    # Second try: take the links out by hand and clear read-only marks, then delete again.
    try {
        $stack = New-Object System.Collections.Stack
        $stack.Push($Path)
        while ($stack.Count -gt 0) {
            $dir = [string]$stack.Pop()
            $files = @()
            try { $files = @([System.IO.Directory]::GetFiles($dir)) } catch { $files = @() }
            foreach ($file in $files) {
                try {
                    $attributes = [System.IO.File]::GetAttributes($file)
                    if (([int]$attributes -band [int][System.IO.FileAttributes]::ReparsePoint) -ne 0) { [System.IO.File]::Delete($file); continue }
                    if (([int]$attributes -band [int][System.IO.FileAttributes]::ReadOnly) -ne 0) {
                        [System.IO.File]::SetAttributes($file, [System.IO.FileAttributes]([int]$attributes -band (-bnot [int][System.IO.FileAttributes]::ReadOnly)))
                    }
                } catch { }
            }
            $subs = @()
            try { $subs = @([System.IO.Directory]::GetDirectories($dir)) } catch { $subs = @() }
            foreach ($sub in $subs) {
                if (Test-SwishReparsePoint $sub) { try { [System.IO.Directory]::Delete($sub, $false) } catch { } }
                else {
                    try {
                        $attributes = [System.IO.File]::GetAttributes($sub)
                        if (([int]$attributes -band [int][System.IO.FileAttributes]::ReadOnly) -ne 0) {
                            [System.IO.File]::SetAttributes($sub, [System.IO.FileAttributes]([int]$attributes -band (-bnot [int][System.IO.FileAttributes]::ReadOnly)))
                        }
                    } catch { }
                    $stack.Push($sub)
                }
            }
        }
    } catch { }
    try { [System.IO.Directory]::Delete($Path, $true) } catch { }
    if (-not [System.IO.Directory]::Exists($Path)) { return }
    # Third try (paths longer than .NET can handle): rd /s /q with the \\?\ form of the path. rd takes a junction
    # or link away as a link and never empties what it points to (a robocopy mirror of an empty folder would).
    # The path reaches cmd.exe in an environment variable, so no character in it is read as a command.
    $long = $Path.TrimEnd('\')
    if ($long.StartsWith('\\?\', [System.StringComparison]::Ordinal)) { }
    elseif ($long.StartsWith('\\', [System.StringComparison]::Ordinal)) { $long = '\\?\UNC\' + $long.Substring(2) }
    else { $long = '\\?\' + $long }
    try { $null = Invoke-SwishCapture -FilePath (Get-SwishCmdExe) -Arguments '/d /v:off /c rd /s /q "%SWISH_RD_PATH%"' -TimeoutSec 1800 -Environment @{ SWISH_RD_PATH = $long } } catch { }
    try { [System.IO.Directory]::Delete($Path, $true) } catch { }
    if ([System.IO.Directory]::Exists($Path)) {
        throw (New-Object System.IO.IOException -ArgumentList ('the folder ' + $Path + ' could not be removed (a program has a file inside it open)'))
    }
}

function Resolve-SwishBuildPath {
    # A build path of a recipe ('dist', '.next', 'server\dist'): @{ Rel; Full }. It must be inside the app
    # folder and must not be the app folder itself.
    param([string]$Path)
    $run = Get-SwishRun
    $root = ([string]$run.Root).TrimEnd('\')
    $full = Join-SwishRoot -Relative $Path
    if ([string]::Equals($full, $root, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw (New-SwishFailure -Message ('"' + $Path + '" is the app folder itself; name the build folder inside it (an error in the recipe)'))
    }
    return @{ Rel = $full.Substring($root.Length + 1); Full = $full }
}

function Save-SwishBuild {
    # Copies each existing build folder (the previous build output: 'dist', '.next', ...) into the backup folder
    # of this run (robocopy /MIR), so a failed build can be undone. A path that does not exist yet is remembered
    # as "was absent" (a roll-back removes what the build created). Free disk space is checked first (size of
    # the folder * 1.2). Any problem fails the step BEFORE anything was rebuilt.
    #   -ExcludeDirs   folder NAMES that are neither saved nor restored (a cache)
    param([string[]]$Paths = @(), [string[]]$ExcludeDirs = @())
    Assert-SwishMayChange -Command 'Save-SwishBuild'
    $run = Get-SwishRun
    if ([string]$run.BackupDir -eq '') { throw (New-SwishFailure -Message 'there is no backup folder for this run, so the previous build cannot be saved') }
    $excluded = @()
    foreach ($name in @($ExcludeDirs)) { $text = ([string]$name).Trim(); if ($text -ne '') { $excluded += $text } }
    foreach ($item in @($Paths)) {
        if ([string]::IsNullOrEmpty(([string]$item).Trim())) { continue }
        $where = Resolve-SwishBuildPath -Path ([string]$item)
        $rel = [string]$where.Rel
        $live = [string]$where.Full
        $known = $false
        foreach ($entry in @($run.Builds)) { if ([string]::Equals([string]$entry.Rel, $rel, [System.StringComparison]::OrdinalIgnoreCase)) { $known = $true; break } }
        if ($known) { Write-SwishLine ('   (' + $live + ' was already saved in this run)'); continue }
        $saved = [System.IO.Path]::Combine([System.IO.Path]::Combine([string]$run.BackupDir, 'build'), $rel)
        if (-not [System.IO.Directory]::Exists($live) -and -not [System.IO.File]::Exists($live)) {
            Write-SwishLine ('   ' + $live + ' does not exist yet (a roll-back removes what the build creates there).')
            $run.BuildBegun = $true
            Set-SwishChanged
            [void]$run.Builds.Add(@{ Rel = $rel; Path = $live; Saved = $saved; Absent = $true; IsFile = $false; ExcludeDirs = $excluded; Files = 0; Bytes = [long]0; Restored = $false })
            continue
        }
        if ([System.IO.File]::Exists($live)) {
            $bytes = $null
            try {
                $bytes = Read-SwishBytes -Path $live
                $parent = [System.IO.Path]::GetDirectoryName($saved)
                if (-not [System.IO.Directory]::Exists($parent)) { [void][System.IO.Directory]::CreateDirectory($parent) }
                [System.IO.File]::WriteAllBytes($saved, $bytes)
                if ((Get-SwishSha256 -Path $saved) -ne (Get-SwishSha256Bytes -Bytes $bytes)) { throw (New-Object System.IO.IOException -ArgumentList 'the saved copy read back differs') }
            } catch { throw (New-SwishFailure -Message ('the previous build file ' + $live + ' could not be saved (' + (Get-SwishErrorInfo $_).Message + '). Nothing was rebuilt')) }
            $run.BuildBegun = $true
            Set-SwishChanged
            [void]$run.Builds.Add(@{ Rel = $rel; Path = $live; Saved = $saved; Absent = $false; IsFile = $true; ExcludeDirs = $excluded; Files = 1; Bytes = [long]$bytes.Length; Restored = $false })
            Write-SwishLine ('   OK - saved the previous ' + $live + '.')
            continue
        }
        if (Test-SwishReparsePoint $live) {
            throw (New-SwishFailure -Message ('the previous build ' + $live + ' is a junction or link to another folder; such a build folder cannot be saved and put back safely. Nothing was rebuilt'))
        }
        $info = $null
        try { $info = Get-SwishTreeInfo -Path $live -ExcludeDirs $excluded }
        catch { throw (New-SwishFailure -Message ('the previous build ' + $live + ' could not be read (' + (Get-SwishErrorInfo $_).Message + '). Nothing was rebuilt')) }
        # robocopy never copies a junction or link (/XJ), so each one is recorded and a roll-back makes it again.
        $links = @()
        try { $links = @(Get-SwishTreeLinks -Path $live -ExcludeDirs $excluded) }
        catch { throw (New-SwishFailure -Message ('the previous build ' + $live + ' holds a junction or link that cannot be recorded (' + (Get-SwishErrorInfo $_).Message + '), so it could not be put back as it is. Nothing was rebuilt')) }
        $need = [long]([double]$info.Bytes * 1.2)
        $free = Get-SwishFreeSpace -Path $saved
        if ($free -ge 0 -and $free -lt $need) {
            throw (New-SwishFailure -Message ('not enough free disk space to save the previous build ' + $live + ': ' + (Format-SwishSize $need) + ' are needed, ' + (Format-SwishSize $free) + ' are free on ' + [System.IO.Path]::GetPathRoot($saved) + '. Nothing was rebuilt'))
        }
        Write-SwishLine ('   Saving the previous build ' + $live + ' (' + $info.Files + ' files, ' + (Format-SwishSize ([long]$info.Bytes)) + ') ...')
        try {
            $parent = [System.IO.Path]::GetDirectoryName($saved)
            if (-not [System.IO.Directory]::Exists($parent)) { [void][System.IO.Directory]::CreateDirectory($parent) }
        } catch { throw (New-SwishFailure -Message ('the backup folder ' + $saved + ' could not be created (' + (Get-SwishErrorInfo $_).Message + '). Nothing was rebuilt')) }
        $copy = Invoke-SwishRobocopy -Source $live -Destination $saved -Switches '/MIR' -ExcludeDirs $excluded
        if (-not $copy.Ok) {
            throw (New-SwishFailure -Message ('the previous build ' + $live + ' could not be saved (robocopy exit code ' + $copy.ExitCode + ' ' + $copy.Detail + '). Nothing was rebuilt'))
        }
        $check = Get-SwishTreeInfo -Path $saved -ExcludeDirs $excluded
        $gap = Get-SwishTreeGap -Have $check -Want $info
        if ($gap -ne '') {
            throw (New-SwishFailure -Message ('the saved copy of ' + $live + ' is not complete (' + $gap + '). Nothing was rebuilt'))
        }
        if ($links.Count -gt 0) {
            # A list for a person who puts the saved copy back by hand (a roll-back uses the run's own record).
            $lines = @('# Junctions and links inside ' + $live + ' (robocopy does not copy them). Kind, path, target:')
            foreach ($link in $links) { $lines += ([string]$link.Kind + "`t" + [string]$link.Rel + "`t" + [string]$link.Target) }
            try { [System.IO.File]::WriteAllText($saved.TrimEnd('\') + '.swish-links.txt', (($lines -join "`r`n") + "`r`n"), (New-Object System.Text.UTF8Encoding -ArgumentList $false)) } catch { }
        }
        $run.BuildBegun = $true
        Set-SwishChanged
        [void]$run.Builds.Add(@{ Rel = $rel; Path = $live; Saved = $saved; Absent = $false; IsFile = $false; ExcludeDirs = $excluded; Files = [int]$info.Files; Bytes = [long]$info.Bytes; Links = $links; Restored = $false })
        if ($links.Count -gt 0) { Write-SwishLine ('   (' + $links.Count + ' junction(s) or link(s) inside are recorded; a roll-back makes them again - what they point to is not copied or touched)') }
        Write-SwishLine ('   OK - saved the previous ' + $live + '.')
    }
}

function Move-SwishTreeAcross {
    # Moves a folder to another drive. A rename in place first proves that no program has a file inside it
    # open (nothing is changed when one has); then robocopy /E /MOVE carries it over. robocopy never carries a
    # junction or link (/XJ): each one is recorded first and made again at the destination (a link that points
    # into the moved folder is pointed to its new place). Returns one text per link that could not be made
    # again (none = all of them are there).
    param([string]$Source, [string]$Destination)
    $parking = $Source.TrimEnd('\') + '.swish-moving'
    if ([System.IO.Directory]::Exists($parking) -or [System.IO.File]::Exists($parking)) {
        throw (New-SwishFailure -Message ($parking + ' is in the way (left by an earlier run). Look at it, remove it, then run the deploy again. Nothing was changed'))
    }
    if (Test-SwishReparsePoint $Source) { throw (New-SwishFailure -Message ($Source + ' is a junction or link to another folder and is not moved. Nothing was changed')) }
    $links = @()
    try { $links = @(Get-SwishTreeLinks -Path $Source) }
    catch { throw (New-SwishFailure -Message ($Source + ' could not be moved: it holds a junction or link that cannot be recorded (' + (Get-SwishErrorInfo $_).Message + '). Nothing was changed')) }
    try { [System.IO.Directory]::Move($Source, $parking) }
    catch { throw (New-SwishFailure -Message ($Source + ' could not be moved: a program has a file inside it open (' + (Get-SwishErrorInfo $_).Message + '). Nothing was changed')) }
    $copy = Invoke-SwishRobocopy -Source $parking -Destination $Destination -Switches '/E /MOVE'
    if (-not $copy.Ok) {
        # Put back what was carried over already, then give the folder its name back.
        try { $null = Invoke-SwishRobocopy -Source $Destination -Destination $parking -Switches '/E /MOVE' } catch { }
        $named = $false
        try { [System.IO.Directory]::Move($parking, $Source); $named = $true } catch { $named = $false }
        $state = 'It was put back'
        if (-not $named) { $state = 'It is now named ' + $parking + ' - rename it back by hand' }
        throw (New-SwishFailure -Message ($Source + ' could not be moved to ' + $Destination + ' (robocopy exit code ' + $copy.ExitCode + ' ' + $copy.Detail + '). ' + $state))
    }
    $moved = @()
    $from = $Source.TrimEnd('\') + '\'
    foreach ($link in $links) {
        $target = [string]$link.Target
        if ($target.StartsWith($from, [System.StringComparison]::OrdinalIgnoreCase)) { $target = $Destination.TrimEnd('\') + '\' + $target.Substring($from.Length) }
        $moved += @{ Rel = $link.Rel; Kind = $link.Kind; Target = $target; IsDir = $link.IsDir }
    }
    $lost = @(Restore-SwishTreeLinks -Path $Destination -Links $moved)
    # Remove-SwishTree takes what robocopy left behind (the links) away as links only.
    if ([System.IO.Directory]::Exists($parking)) { try { Remove-SwishTree -Path $parking } catch { } }
    return $lost
}

function Move-SwishFolder {
    # Moves a folder: a rename when both paths are on the same drive (instant; junctions and links inside stay as
    # they are), else Move-SwishTreeAcross. Returns one text per link that could not be made again (none = all).
    param([string]$Source, [string]$Destination)
    $parent = [System.IO.Path]::GetDirectoryName($Destination)
    if (-not [System.IO.Directory]::Exists($parent)) { [void][System.IO.Directory]::CreateDirectory($parent) }
    $sameDrive = [string]::Equals([System.IO.Path]::GetPathRoot($Source), [System.IO.Path]::GetPathRoot($Destination), [System.StringComparison]::OrdinalIgnoreCase)
    if (-not $sameDrive) { return @(Move-SwishTreeAcross -Source $Source -Destination $Destination) }
    try { [System.IO.Directory]::Move($Source, $Destination) }
    catch {
        if ([System.IO.Directory]::Exists($Source) -and -not [System.IO.Directory]::Exists($Destination)) {
            throw (New-SwishFailure -Message ($Source + ' could not be moved: a program has a file inside it open (' + (Get-SwishErrorInfo $_).Message + '). Nothing was changed. Close what uses that folder, then run the deploy again'))
        }
        throw
    }
}

function Move-SwishAside {
    # Renames a big folder (the hub's node_modules) into the backup folder of this run - instant on the same
    # drive - so a clean install can run and a roll-back can move it back. Fails cleanly (nothing changed) when
    # a program has a file inside it open. On another drive it falls back to robocopy /MOVE.
    param([string]$Path)
    Assert-SwishMayChange -Command 'Move-SwishAside'
    $run = Get-SwishRun
    if ([string]$run.BackupDir -eq '') { throw (New-SwishFailure -Message 'there is no backup folder for this run, so nothing can be moved aside') }
    $where = Resolve-SwishBuildPath -Path $Path
    $rel = [string]$where.Rel
    $live = [string]$where.Full
    foreach ($entry in @($run.Asides)) {
        if ([string]::Equals([string]$entry.Rel, $rel, [System.StringComparison]::OrdinalIgnoreCase)) { Write-SwishLine ('   (' + $live + ' was already moved aside in this run)'); return }
    }
    $saved = [System.IO.Path]::Combine([System.IO.Path]::Combine([string]$run.BackupDir, 'aside'), $rel)
    if (-not [System.IO.Directory]::Exists($live)) {
        if ([System.IO.File]::Exists($live)) { throw (New-SwishFailure -Message ($live + ' is a file, not a folder (an error in the recipe)')) }
        Write-SwishLine ('   ' + $live + ' does not exist (a roll-back removes what is created there).')
        $run.BuildBegun = $true
        Set-SwishChanged
        [void]$run.Asides.Add(@{ Rel = $rel; Path = $live; Saved = $saved; Absent = $true; Restored = $false })
        return
    }
    if ([System.IO.Directory]::Exists($saved) -or [System.IO.File]::Exists($saved)) { throw (New-SwishFailure -Message ($saved + ' already exists in the backup folder of this run. Nothing was changed')) }
    Write-SwishLine ('   Moving ' + $live + ' aside (to ' + $saved + ') ...')
    $lost = @(Move-SwishFolder -Source $live -Destination $saved)
    $run.BuildBegun = $true
    Set-SwishChanged
    [void]$run.Asides.Add(@{ Rel = $rel; Path = $live; Saved = $saved; Absent = $false; Restored = $false })
    if ($lost.Count -gt 0) {
        Add-SwishNote -Warning ($live + ' was moved aside to ' + $saved + ', but ' + $lost.Count + ' junction(s) or link(s) inside could not be made again there (a roll-back would bring the folder back without them): ' + $lost[0])
    }
    Write-SwishLine '   OK - moved aside.'
}

function Restore-SwishBuild {
    # Roll-back of Save-SwishBuild / Move-SwishAside, newest first: a folder that was moved aside comes back
    # (what was created in its place is deleted), a saved build is mirrored back (robocopy /MIR, every file
    # written again), something that "was absent" is removed. Each action stands alone; one that fails is a
    # WARNING naming where the saved copy is. Returns $true only when everything is verified back.
    $run = Get-SwishRun
    $allBack = $true
    $asides = @($run.Asides)
    for ($i = $asides.Count - 1; $i -ge 0; $i--) {
        $entry = $asides[$i]
        if ($entry.Restored) { continue }
        $live = [string]$entry.Path
        $saved = [string]$entry.Saved
        try {
            if ($entry.Absent) {
                if ([System.IO.Directory]::Exists($live)) { Remove-SwishTree -Path $live }
                if ([System.IO.Directory]::Exists($live)) { throw (New-Object System.IO.IOException -ArgumentList 'it is still there') }
                $entry.Restored = $true
                continue
            }
            if (-not [System.IO.Directory]::Exists($saved)) { throw (New-Object System.IO.IOException -ArgumentList ('the copy that was moved aside is not in ' + $saved + ' any more')) }
            if ([System.IO.Directory]::Exists($live)) { Remove-SwishTree -Path $live }
            $lost = @(Move-SwishFolder -Source $saved -Destination $live)
            if (-not [System.IO.Directory]::Exists($live) -or [System.IO.Directory]::Exists($saved)) { throw (New-Object System.IO.IOException -ArgumentList 'the move back did not complete') }
            $entry.Restored = $true
            if ($lost.Count -gt 0) {
                $allBack = $false
                Add-SwishNote -Warning ($live + ' is back, but ' + $lost.Count + ' junction(s) or link(s) inside could not be made again: ' + $lost[0])
                continue
            }
            Write-SwishLine ('   OK - ' + $live + ' is back.')
        } catch {
            $allBack = $false
            if ($entry.Absent) { Add-SwishNote -Warning ($live + ' was created by this deploy and could not be removed again (' + (Get-SwishErrorInfo $_).Message + ').') }
            else { Add-SwishNote -Warning ($live + ' could not be put back (' + (Get-SwishErrorInfo $_).Message + '). The folder of before this deploy is ' + $saved + '.') }
        }
    }
    $builds = @($run.Builds)
    for ($i = $builds.Count - 1; $i -ge 0; $i--) {
        $entry = $builds[$i]
        if ($entry.Restored) { continue }
        $live = [string]$entry.Path
        $saved = [string]$entry.Saved
        try {
            if ($entry.Absent) {
                if ([System.IO.Directory]::Exists($live) -or [System.IO.File]::Exists($live)) { Remove-SwishTree -Path $live }
                if ([System.IO.Directory]::Exists($live) -or [System.IO.File]::Exists($live)) { throw (New-Object System.IO.IOException -ArgumentList 'it is still there') }
                $entry.Restored = $true
                continue
            }
            if ($entry.IsFile) {
                $bytes = Read-SwishBytes -Path $saved
                $same = $false
                try { $same = ([System.IO.File]::Exists($live) -and (Get-SwishSha256 -Path $live) -eq (Get-SwishSha256Bytes -Bytes $bytes)) } catch { $same = $false }
                if (-not $same) {
                    if ([System.IO.Directory]::Exists($live)) { Remove-SwishTree -Path $live }
                    $parent = [System.IO.Path]::GetDirectoryName($live)
                    if (-not [System.IO.Directory]::Exists($parent)) { [void][System.IO.Directory]::CreateDirectory($parent) }
                    Write-SwishFileRetry -Path $live -Bytes $bytes
                    if ((Get-SwishSha256 -Path $live) -ne (Get-SwishSha256Bytes -Bytes $bytes)) { throw (New-Object System.IO.IOException -ArgumentList 'the file read back differs') }
                }
                $entry.Restored = $true
                Write-SwishLine ('   OK - the previous ' + $live + ' is back.')
                continue
            }
            if (-not [System.IO.Directory]::Exists($saved)) { throw (New-Object System.IO.IOException -ArgumentList ('its saved copy is not in ' + $saved + ' any more')) }
            if ([System.IO.File]::Exists($live)) { Remove-SwishFile -Path $live }
            # The live folder itself became a link: take the link away (never what it points to).
            if (Test-SwishReparsePoint $live) { [System.IO.Directory]::Delete($live, $false) }
            if (-not [System.IO.Directory]::Exists($live)) { [void][System.IO.Directory]::CreateDirectory($live) }
            # Every junction and link inside the live folder goes first, as a link: the mirror's purge would
            # otherwise delete everything inside what it points to (a package in node_modules, ...).
            Remove-SwishTreeLinks -Path $live -ExcludeDirs @($entry.ExcludeDirs)
            # /IS /IT: every file is written again, also one that looks unchanged by size and time.
            $copy = Invoke-SwishRobocopy -Source $saved -Destination $live -Switches '/MIR /IS /IT' -ExcludeDirs @($entry.ExcludeDirs)
            if (-not $copy.Ok) { throw (New-Object System.IO.IOException -ArgumentList ('robocopy exit code ' + $copy.ExitCode + ' ' + $copy.Detail)) }
            $check = Get-SwishTreeInfo -Path $live -ExcludeDirs @($entry.ExcludeDirs)
            $gap = Get-SwishTreeGap -Have $check -Want @{ Files = $entry.Files; Bytes = $entry.Bytes }
            if ($gap -ne '') { throw (New-Object System.IO.IOException -ArgumentList ('not everything is back: ' + $gap)) }
            $links = @()
            if ($entry.ContainsKey('Links')) { $links = @($entry.Links) }
            $lost = @(Restore-SwishTreeLinks -Path $live -Links $links)
            if ($lost.Count -gt 0) { throw (New-Object System.IO.IOException -ArgumentList ('its files are back, but ' + $lost.Count + ' of its ' + $links.Count + ' junction(s) or link(s) could not be made again: ' + $lost[0])) }
            $entry.Restored = $true
            $linkText = ''
            if ($links.Count -gt 0) { $linkText = ', ' + $links.Count + ' junction(s) or link(s)' }
            Write-SwishLine ('   OK - the previous build ' + $live + ' is back (' + $entry.Files + ' files' + $linkText + ').')
        } catch {
            $allBack = $false
            if ($entry.Absent) { Add-SwishNote -Warning ($live + ' was created by this deploy and could not be removed again (' + (Get-SwishErrorInfo $_).Message + ').') }
            else { Add-SwishNote -Warning ('the previous build ' + $live + ' could not be put back (' + (Get-SwishErrorInfo $_).Message + '). Its saved copy is ' + $saved + '.') }
        }
    }
    return $allBack
}

function ConvertTo-SwishPackageFolder {
    # The folder of an npm package below node_modules: 'express' -> 'express', '@types/node' -> '@types\node'
    # (spec addendum D12: a scoped name starts with @ and holds exactly one /). '' when the name is not a plain
    # package name ('../x', 'a/b', '@a/b/c', 'name@2' - versions are not supported).
    param([AllowNull()][AllowEmptyString()][string]$Name)
    $text = ([string]$Name).Trim()
    $part = '[A-Za-z0-9~-][A-Za-z0-9._~-]{0,213}'
    if ($text -cmatch ('^@(' + $part + ')/(' + $part + ')\z')) { return ('@' + $Matches[1] + '\' + $Matches[2]) }
    if ($text -cmatch ('^' + $part + '\z')) { return $text }
    return ''
}

function Install-SwishPackages {
    # Packages for the build. When node_modules\<name>\package.json exists for every name in -Needs, nothing is
    # done at all (no release of this round needs a new package). A scoped name ('@types/node') is looked for in
    # node_modules\@types\node (spec addendum D12). Otherwise: npm install --no-audit --no-fund (plus
    # --include=dev with -IncludeDev) with live output, and afterwards every needed package must be there.
    # Never "npm ci" (it deletes node_modules first). An empty -Needs always runs the install.
    param([string]$Dir = '.', [string[]]$Needs = @(), [switch]$IncludeDev, [double]$TimeoutMin = 20)
    Assert-SwishMayChange -Command 'Install-SwishPackages'
    $run = Get-SwishRun
    $folder = Join-SwishRoot -Relative $Dir
    if (-not [System.IO.Directory]::Exists($folder)) { throw (New-SwishFailure -Message ('the folder ' + $folder + ' does not exist (needed for the packages)')) }
    $names = @()
    $subFolders = @{}
    foreach ($name in @($Needs)) {
        $text = ([string]$name).Trim()
        if ($text -eq '') { continue }
        $sub = ConvertTo-SwishPackageFolder $text
        if ($sub -eq '') { throw (New-SwishFailure -Message ('Install-SwishPackages: "' + $text + '" is not a package name (a name like express or @types/node, without a version) - an error in the recipe')) }
        $names += $text
        $subFolders[$text] = $sub
    }
    $modules = [System.IO.Path]::Combine($folder, 'node_modules')
    $missing = @()
    foreach ($name in $names) {
        $marker = [System.IO.Path]::Combine([System.IO.Path]::Combine($modules, [string]$subFolders[$name]), 'package.json')
        if (-not [System.IO.File]::Exists($marker)) { $missing += $name }
    }
    if ($names.Count -gt 0 -and $missing.Count -eq 0) {
        Write-SwishLine '   OK - packages are already installed - nothing to download.'
        return
    }
    if ($missing.Count -gt 0) { Write-SwishLine ('   Not installed yet: ' + ($missing -join ', ') + '. Installing the packages ...') }
    $arguments = 'install --no-audit --no-fund'
    if ($IncludeDev) { $arguments = $arguments + ' --include=dev' }
    # from here on node_modules may change (npm adds, updates or removes packages) - and it is never backed up
    $run.PackagesInstalled = $true
    $run.PackagesFolder = $modules
    Set-SwishChanged
    Invoke-SwishNpm -Dir $Dir -Arguments $arguments -TimeoutMin $TimeoutMin
    $still = @()
    foreach ($name in $names) {
        $marker = [System.IO.Path]::Combine([System.IO.Path]::Combine($modules, [string]$subFolders[$name]), 'package.json')
        if (-not [System.IO.File]::Exists($marker)) { $still += $name }
    }
    if ($still.Count -gt 0) {
        throw (New-SwishFailure -Message ('npm install finished, but these packages are still not in ' + $modules + ': ' + ($still -join ', ')))
    }
    Write-SwishLine '   OK - the packages are installed.'
}

function Assert-SwishBuilt {
    # Proves that the build really produced its output: every path must exist and be written at or after the
    # start of this deploy (2 s tolerance). A folder passes when a file in it (at any depth) is that new.
    # Otherwise a failure that names the missing or old path.
    param([string[]]$Paths = @())
    $run = Get-SwishRun
    $limit = ([DateTime]$run.StartedUtc).AddSeconds(-2)
    foreach ($item in @($Paths)) {
        if ([string]::IsNullOrEmpty(([string]$item).Trim())) { continue }
        $full = Join-SwishRoot -Relative ([string]$item)
        if ([System.IO.File]::Exists($full)) {
            $written = [System.IO.File]::GetLastWriteTimeUtc($full)
            if ($written -lt $limit) {
                throw (New-SwishFailure -Message ('the build did not produce ' + $full + ': the file there is from ' + (Format-SwishStamp -When $written.ToLocalTime() -Format 'yyyy-MM-dd HH:mm:ss') + ', before this deploy began'))
            }
            continue
        }
        if (-not [System.IO.Directory]::Exists($full)) { throw (New-SwishFailure -Message ('the build did not produce ' + $full + ' (it does not exist)')) }
        $fresh = $false
        $stack = New-Object System.Collections.Stack
        $stack.Push($full)
        while ($stack.Count -gt 0 -and -not $fresh) {
            $dir = New-Object System.IO.DirectoryInfo -ArgumentList ([string]$stack.Pop())
            foreach ($file in $dir.GetFiles()) { if ($file.LastWriteTimeUtc -ge $limit) { $fresh = $true; break } }
            if ($fresh) { break }
            foreach ($sub in $dir.GetDirectories()) {
                if (([int]$sub.Attributes -band [int][System.IO.FileAttributes]::ReparsePoint) -eq 0) { $stack.Push($sub.FullName) }
            }
        }
        if (-not $fresh) { throw (New-SwishFailure -Message ('the build did not produce ' + $full + ': no file in that folder was written since this deploy began')) }
    }
    Write-SwishLine '   OK - the build output is there and new.'
}

# ---------------------------------------------------------------------------------------------------------------------
#  The engine: Invoke-SwishDeploy (spec 3.1), roll-back (spec 9), hold (spec 11), result (spec 4.3)
#
#  Functions that are on the call stack while code of a RECIPE runs (Invoke-SwishDeploy, Invoke-SwishDeployCore,
#  Invoke-SwishPreCheck, Invoke-SwishSteps, Step, Invoke-SwishVerification) name every local variable $sw...:
#  PowerShell looks variables up through the callers, and a step block that reads $Root or $Port must get the
#  recipe's value.
#
#  Order of a deploy: E0 pre-flight, E1 lock, E2 service (+ E2b pre-flight health, addendum D3), E3 secret,
#  E4 manifest and server-file check, App.PreCheck (D10), E5 backup + copy, E6 steps (Skip-SwishIfCurrent, D8),
#  E7 final check, E8 success tail (+ last-success.json, D8), E9 result.
# ---------------------------------------------------------------------------------------------------------------------

function Test-SwishAdministrator {
    # True when this process runs with administrator rights (elevated). Never throws ($false when unknown).
    try {
        $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = New-Object System.Security.Principal.WindowsPrincipal -ArgumentList $identity
        return [bool]$principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch { return $false }
}

function Initialize-SwishRun {
    # Builds the state of a run ($script:Swish, $S in a recipe) from the parameters of Invoke-SwishDeploy.
    # Every key exists from here on. Returns '' or what is wrong with the recipe's -App / parameters.
    param($App, [string]$Mode = 'Deploy', [string]$Package = '', [string]$Manifest = '', [string]$ResultFile = '', [bool]$Force = $false, $Steps = $null)
    $now = Get-Date
    $run = @{
        Code = ''; Name = ''; Root = ''; Service = ''; ServiceDirs = @(); Port = 0; Handoff = ''; PublicUrl = ''
        HealthPath = '/'; HealthSeconds = 90; ProbeSeconds = 120; SettleSeconds = 15; HubDir = $script:SwishDefaultHubDir; BackupRoot = ''
        OldBuildHint = ''; Git = $null; Verify = $null; PreCheck = $null; App = @{}
        Mode = 'Deploy'; Package = ''; Manifest = ''; ManifestData = $null; ManifestId = ''; PackageMode = $false; ResultFile = ''
        CopyResult = $null; SettingsChanged = $false; PackagesInstalled = $false; PackagesFolder = ''; SkipRest = $false; Skipped = $false
        Force = [bool]$Force; Steps = $Steps; TestMode = (Test-SwishTestMode)
        BackupDir = ''; Notes = @(); Warnings = @()
        Phase = ''; Step = ''; StepIndex = 0; StepCount = 0; InSteps = $false; StepRunning = $false; StepsBegun = $false
        FailedStep = ''; Error = ''; ErrorPosition = @(); StartedAt = $now; StartedUtc = $now.ToUniversalTime()
        ServiceLookedFor = $false; ServiceStateAtStart = ''; ServiceWasRunning = $false; AnsweredAtStart = $false
        ServiceTouched = $false; StoppedByRun = $false; StartedByRun = $false; KilledOrphan = $false
        OutageSince = $null; OutageTotal = 0.0; OutageCount = 0; OutageUnknown = $false
        StopSeconds = 90; StartSeconds = 60
        ChangedSinceStart = $false; AnythingChanged = $false; FilesCopyBegun = $false; BuildBegun = $false; Plan = $null
        Builds = (New-Object System.Collections.ArrayList); Asides = (New-Object System.Collections.ArrayList)
        SettingsFiles = @()
        HandoffLocal = 'NOT_CHECKED'; HandoffLocalDetail = ''; HandoffLocalStatus = 0
        HandoffPublic = 'NOT_CHECKED'; HandoffPublicDetail = ''
        HoldWanted = $false; Hold = $false; HoldReason = ''; GitStatus = ''; GitResult = $null
        State = ''; ExitCode = 3; Message = ''; Lines = @(); ServiceStateNow = ''; Completed = $false
        InPreCheck = $false; LeftIn = ''; Interrupted = $false; RollbackBegun = $false; SpecialWrites = @{}
        Marker = ''; Interruption = $null; InterruptedRuns = @(); InterruptedWasRunning = $false; InterruptedWarnings = @()
    }
    $script:Swish = $run
    $script:S = $run
    $script:SwishSecretValue = ''
    $problem = ''
    $wanted = ([string]$Mode).Trim()
    if ($wanted -eq '') { $wanted = 'Deploy' }
    $known = $false
    foreach ($name in @('Deploy', 'Probe', 'Describe')) { if ($wanted -ieq $name) { $run.Mode = $name; $known = $true } }
    if (-not $known) { $problem = '-Mode must be Deploy, Probe or Describe (it is "' + $wanted + '")' }
    if (-not ($App -is [System.Collections.IDictionary])) {
        if ($problem -eq '') { $problem = '-App must be a hashtable that describes the app' }
        return $problem
    }
    $copy = @{}
    foreach ($key in @($App.Keys)) { $copy[[string]$key] = $App[$key] }
    $run.Code = ([string](Get-SwishMapValue $App 'Code' '')).Trim().ToUpperInvariant()
    $run.Name = ([string](Get-SwishMapValue $App 'Name' '')).Trim()
    $run.Service = ([string](Get-SwishMapValue $App 'Service' '')).Trim()
    $run.OldBuildHint = ([string](Get-SwishMapValue $App 'OldBuildHint' '')).Trim()
    if ($run.Code -cnotmatch '^[A-Z][A-Z0-9_]{1,39}\z') { if ($problem -eq '') { $problem = 'App.Code must be 2 to 40 capital letters, digits or _ (for example PMO)' } }
    if ($run.Name -eq '') { if ($problem -eq '') { $problem = 'App.Name is missing' }; $run.Name = $run.Code }
    # Every path is made absolute ONCE, here, from the PROCESS's current folder (spec addendum D5): the
    # orchestrator starts a recipe in the recipe's folder with relative arguments.
    $root = ([string](Get-SwishMapValue $App 'Root' '')).Trim().Trim([char]34)
    $rooted = $false
    if ($root -ne '') { try { $run.Root = ConvertTo-SwishFullPath $root; $rooted = ($run.Root -ne '') } catch { $rooted = $false } }
    if (-not $rooted) { $run.Root = $root; if ($problem -eq '') { $problem = 'App.Root must be the path of the app folder (it is "' + $root + '")' } }
    $port = 0
    try { $port = [int](Get-SwishMapValue $App 'Port' 0) } catch { $port = 0 }
    $run.Port = $port
    if ($port -lt 1 -or $port -gt 65535) { if ($problem -eq '') { $problem = 'App.Port must be a port number from 1 to 65535' } }
    $dirs = @()
    foreach ($dir in @(Get-SwishMapList $App 'ServiceDirs')) {
        $text = ([string]$dir).Trim()
        if ($text -eq '') { continue }
        try { $dirs += (ConvertTo-SwishFullPath $text) } catch { $dirs += $text }
    }
    if ($dirs.Count -eq 0 -and $run.Root -ne '') { $dirs = @($run.Root) }
    $run.ServiceDirs = $dirs
    $handoff = ([string](Get-SwishMapValue $App 'Handoff' '')).Trim()
    if ($handoff -ne '' -and -not $handoff.StartsWith('/', [System.StringComparison]::Ordinal)) { $handoff = '/' + $handoff }
    $run.Handoff = $handoff
    $run.PublicUrl = ([string](Get-SwishMapValue $App 'PublicUrl' '')).Trim().TrimEnd('/')
    $health = ([string](Get-SwishMapValue $App 'HealthPath' '/')).Trim()
    if ($health -eq '') { $health = '/' }
    if (-not $health.StartsWith('/', [System.StringComparison]::Ordinal)) { $health = '/' + $health }
    $run.HealthPath = $health
    foreach ($pair in @(@('HealthSeconds', 90), @('ProbeSeconds', 120))) {
        $value = [int]$pair[1]
        try { $value = [int](Get-SwishMapValue $App ([string]$pair[0]) $pair[1]) } catch { if ($problem -eq '') { $problem = 'App.' + $pair[0] + ' must be a number of seconds' } }
        if ($value -lt 1) { $value = 1 }
        $run[[string]$pair[0]] = $value
    }
    # How long the app is watched after its first good answer (it must stay up); 0 = not watched.
    $settle = 15
    try { $settle = [int](Get-SwishMapValue $App 'SettleSeconds' 15) } catch { if ($problem -eq '') { $problem = 'App.SettleSeconds must be a number of seconds' } }
    if ($settle -lt 0) { $settle = 0 }
    if ($settle -gt 600) { $settle = 600 }
    $run.SettleSeconds = $settle
    $hub = ([string](Get-SwishMapValue $App 'HubDir' '')).Trim().Trim([char]34)
    if ($hub -eq '') { $hub = $script:SwishDefaultHubDir }
    try { $run.HubDir = ConvertTo-SwishFullPath $hub } catch { $run.HubDir = $hub }
    $backup = ([string](Get-SwishMapValue $App 'BackupRoot' '')).Trim().Trim([char]34)
    if ($backup -eq '' -and $rooted) { $backup = [System.IO.Path]::Combine([System.IO.Path]::GetPathRoot($run.Root), '_swish-deploy-backups') }
    try { $run.BackupRoot = ConvertTo-SwishFullPath $backup } catch { $run.BackupRoot = $backup }
    $git = Get-SwishMapValue $App 'Git' $null
    if ($null -ne $git -and -not ($git -is [System.Collections.IDictionary])) { if ($problem -eq '') { $problem = 'App.Git must be a hashtable or $null' }; $git = $null }
    $run.Git = $git
    $verify = Get-SwishMapValue $App 'Verify' $null
    if ($null -ne $verify -and -not ($verify -is [scriptblock])) { if ($problem -eq '') { $problem = 'App.Verify must be a script block or $null' }; $verify = $null }
    $run.Verify = $verify
    $preCheck = Get-SwishMapValue $App 'PreCheck' $null
    if ($null -ne $preCheck -and -not ($preCheck -is [scriptblock])) { if ($problem -eq '') { $problem = 'App.PreCheck must be a script block or $null' }; $preCheck = $null }
    $run.PreCheck = $preCheck
    foreach ($key in @('Code', 'Name', 'Root', 'Service', 'ServiceDirs', 'Port', 'Handoff', 'PublicUrl', 'HealthPath', 'HealthSeconds', 'ProbeSeconds', 'SettleSeconds', 'HubDir', 'BackupRoot', 'OldBuildHint', 'Git', 'Verify', 'PreCheck')) { $copy[$key] = $run[$key] }
    $run.App = $copy
    $package = ([string]$Package).Trim()
    $manifest = ([string]$Manifest).Trim()
    if (($package -eq '') -ne ($manifest -eq '')) { if ($problem -eq '') { $problem = '-Package and -Manifest must be given together (or neither of them)' } }
    elseif ($package -ne '') {
        try { $run.Package = ConvertTo-SwishFullPath $package; $run.Manifest = ConvertTo-SwishFullPath $manifest; $run.PackageMode = $true }
        catch { if ($problem -eq '') { $problem = '-Package or -Manifest is not a valid path' } }
    }
    $resultFile = ([string]$ResultFile).Trim()
    if ($resultFile -ne '') { try { $run.ResultFile = ConvertTo-SwishFullPath $resultFile } catch { $run.ResultFile = '' } }
    if ($run.Mode -eq 'Deploy' -and -not ($Steps -is [scriptblock])) { if ($problem -eq '') { $problem = '-Steps (the script block with the steps) is missing' } }
    return $problem
}

function Set-SwishOutcome {
    # The final state of the run: OK / ROLLED_BACK / DOWN / NOT_DEPLOYED / SKIPPED, its one-line message and
    # extra lines for the screen.
    param([string]$State, [string]$Message = '', [string[]]$Lines = @())
    $run = $script:Swish
    $run.State = $State
    $run.ExitCode = [int]$script:SwishExitCodes[$State]
    $run.Message = ConvertTo-SwishOneLine (Protect-SwishText $Message)
    $run.Lines = @($Lines)
}

function Test-SwishAnyChange {
    # True as soon as this run may have changed anything of the app (files, settings, build, service, a merged
    # "special" file the recipe wrote itself).
    $run = $script:Swish
    if ($run.AnythingChanged -or $run.FilesCopyBegun -or $run.BuildBegun -or $run.PackagesInstalled) { return $true }
    if ($run.ServiceTouched -or $run.StoppedByRun -or $run.StartedByRun -or $run.KilledOrphan) { return $true }
    if ($run.Builds.Count -gt 0 -or $run.Asides.Count -gt 0) { return $true }
    if (Test-SwishSpecialChanged) { return $true }
    return $false
}

function Get-SwishFailureLabel {
    # The name of the part of the deploy a failure belongs to ('' before the deploy changed anything).
    $run = $script:Swish
    if ($run.Phase -eq 'steps') {
        if ($run.StepRunning -and [string]$run.Step -ne '') { return [string]$run.Step }
        return '(outside a step)'
    }
    if ($run.Phase -eq 'copy') { return 'Copy the release files' }
    if ($run.Phase -eq 'verify') { return 'Final check' }
    return ''
}

function Format-SwishServiceArg {
    # A service name as one argument of sc.exe: in double quotes when it holds a blank.
    param([string]$Name)
    if ($Name -match '\s') { return ('"' + $Name + '"') }
    return $Name
}

function Format-SwishFailureText {
    # 'step "Build": npm run build failed with exit code 1' - what failed, in one phrase.
    param([string]$Step = '', [string]$Why = '')
    if ($Step -eq '') { return $Why }
    if ($Step -eq '(outside a step)') { return ('the recipe, outside a step: ' + $Why) }
    return ('step "' + $Step + '": ' + $Why)
}

# ---------------------------------------------------------------------------------------------------------------------
#  Ready or not: the local probe, the public check and the hub's gate file (spec addendum D2, D15, D1)
# ---------------------------------------------------------------------------------------------------------------------

function Resolve-SwishPublicCheckUrl {
    # The address the public check asks instead of <Url> (addendum D15), or '' when nothing may be sent.
    # Outside test mode: <Url> itself (SWISH_TEST_PUBLIC_BASE is ignored there). In test mode:
    # SWISH_TEST_PUBLIC_BASE (for example http://127.0.0.1:21105) replaces scheme + host[:port] of <Url> and the
    # path stays; without it, or when it is not an address on this computer: ''.
    param([string]$Url)
    if (-not (Test-SwishTestMode)) { return $Url }
    $base = ([string]$env:SWISH_TEST_PUBLIC_BASE).Trim().TrimEnd('/')
    if ($base -eq '' -or -not (Test-SwishLoopbackUrl $base)) { return '' }
    $head = [regex]::Match([string]$Url, '^[A-Za-z][A-Za-z0-9+.\-]*://[^/?#]*')
    if (-not $head.Success) { return '' }
    return ($base + ([string]$Url).Substring($head.Length))
}

function Test-SwishPublicRoute {
    # Spec addendum D2: ONE request to <PublicUrl><Handoff> without a token. It only answers "does IIS pass this
    # address on to the app" (the local probe has already told old and new build apart). IIS may replace the
    # body of an error answer with its own page, so the content type does not count:
    #   READY        HTTP 401 or 429 without a WWW-Authenticate header                          (PUBLIC_OK)
    #   BLOCKED      any other HTTP answer: 404, 200, 3xx, 403, 5xx, 401 WITH WWW-Authenticate   (PUBLIC_BLOCKED)
    #   NO_ANSWER    no HTTP answer: DNS, refused, time-out, TLS                                 (PUBLIC_UNKNOWN)
    #   NOT_CHECKED  no PublicUrl, or test mode without SWISH_TEST_PUBLIC_BASE (addendum D15): nothing was sent
    # Returns @{ State; Url (the address asked); Status; Detail; Skipped (the NOTE when nothing was sent in test
    # mode) }. Never throws.
    $run = Get-SwishRun
    $result = @{ State = 'NOT_CHECKED'; Url = ''; Status = 0; Detail = ''; Skipped = '' }
    if ([string]$run.PublicUrl -eq '' -or [string]$run.Handoff -eq '') { return $result }
    $public = [string]$run.PublicUrl + [string]$run.Handoff
    $url = Resolve-SwishPublicCheckUrl -Url $public
    if ($url -eq '') {
        $result.Detail = 'public check skipped in test mode'
        $result.Skipped = 'public check skipped in test mode - nothing was sent to ' + $public + '.'
        if (([string]$env:SWISH_TEST_PUBLIC_BASE).Trim() -ne '') {
            $result.Skipped = 'public check skipped in test mode - SWISH_TEST_PUBLIC_BASE is not an address on this computer, so nothing was sent.'
        }
        return $result
    }
    $result.Url = $url
    Write-SwishLine ('   Checking the public address ' + $url + ' ...')
    $http = Invoke-SwishHttpGet -Url $url -TimeoutSec 10
    if (-not $http.Answered) {
        $result.State = 'NO_ANSWER'
        $result.Detail = 'no HTTP answer'
        if ([string]$http.Error -ne '') { $result.Detail = 'no HTTP answer (' + [string]$http.Error + ')' }
        return $result
    }
    $status = [int]$http.Status
    $type = [string]$http.ContentType
    if ($type -eq '') { $type = 'no content type' }
    $result.Status = $status
    $result.Detail = 'HTTP ' + $status + ' (' + $type + ')'
    if ($http.WwwAuthenticate) { $result.Detail = $result.Detail + ' with WWW-Authenticate' }
    if (($status -eq 401 -or $status -eq 429) -and -not $http.WwwAuthenticate) { $result.State = 'READY' }
    else { $result.State = 'BLOCKED' }
    return $result
}

function Update-SwishReady {
    # Spec addendum D2 - THE ONE rule for "ready", used by the deploy tail (E8), Probe mode and the roll-back (R5):
    #     ready(CODE) = the LOCAL probe is READY  AND  the PUBLIC check (Test-SwishPublicRoute) did not answer BLOCKED.
    # The public check is made only when the local route is READY (an app that is not ready here is not ready,
    # whatever IIS does). NO_ANSWER (a NOTE) and NOT_CHECKED do not change readiness; BLOCKED is a WARNING.
    # The decision goes into the hub's gate file (Update-SwishHold, addendum D1: ready = NOT hold); $S.Hold and
    # $S.HoldReason then say what that file REALLY says (Read-SwishHold); $S.HandoffPublic is READY | BLOCKED |
    # NO_ANSWER | NOT_CHECKED.
    #   -Probe   ask the local route once more first (the answer of this moment decides); without it the answer
    #            the run already has ($S.HandoffLocal, from the final verification) is used.
    # Never throws; never fails a deploy.
    param([switch]$Probe)
    $run = $script:Swish
    try {
        if ([string]$run.Handoff -eq '') { return }
        if ($Probe) {
            $answer = Test-SwishHandoff -Url (Get-SwishLocalUrl -Path ([string]$run.Handoff)) -TimeoutSec 5
            Set-SwishHandoffLocal -Probe $answer
        }
        $run.HandoffPublic = 'NOT_CHECKED'
        $run.HandoffPublicDetail = ''
        $local = [string]$run.HandoffLocal
        $ready = ($local -eq 'READY')
        $reason = ''
        if (-not $ready) {
            if ($local -eq 'NO_ANSWER') { $reason = $run.Name + ' does not answer on this server (port ' + $run.Port + ')' }
            elseif ($local -eq 'NO_SECRET') { $reason = 'the running ' + $run.Name + ' does not see its sign-on secret' }
            elseif ($local -eq 'OTHER') { $reason = 'the sign-on route of this release is not installed in the running ' + $run.Name + ' (' + $run.HandoffLocalDetail + ')' }
            else { $reason = 'the sign-on route of ' + $run.Name + ' was not checked' }
        } else {
            $public = Test-SwishPublicRoute
            $run.HandoffPublic = [string]$public.State
            $run.HandoffPublicDetail = [string]$public.Detail
            if ($public.State -eq 'READY') {
                Write-SwishLine '   OK - the sign-on route also answers through the public address.'
            } elseif ($public.State -eq 'BLOCKED') {
                $ready = $false
                $reason = 'installed and answering on this server, but ' + $public.Url + ' answered HTTP ' + $public.Status + ': IIS does not pass this address on to the app'
                Add-SwishNote -Warning ($reason + '. Sign-on to ' + $run.Name + ' stays on hold until that is fixed.')
            } elseif ($public.State -eq 'NO_ANSWER') {
                Add-SwishNote ('the public address ' + $public.Url + ' could not be checked from this server (' + $public.Detail + ').')
            } elseif ([string]$public.Skipped -ne '') {
                Add-SwishNote ([string]$public.Skipped)
            }
        }
        $hold = -not $ready
        $reason = ConvertTo-SwishOneLine (Protect-SwishText $reason)
        $run.Hold = $hold
        $run.HoldReason = $reason
        $code = [string]$run.Code
        $hubDir = [string]$run.HubDir
        $written = $false
        $out = @(Update-SwishHold -HubDir $hubDir -Code $code -Hold $hold -Reason $reason)
        if ($out.Count -gt 0 -and $out[$out.Count - 1] -is [bool]) { $written = [bool]$out[$out.Count - 1] }
        # What the file REALLY says now, read the way the hub reads it (spec addendum D1: sign-on is ON only when
        # the entry of this code says ready = true; no entry, or anything else, is "on hold").
        $cur = @{ Exists = $false; Unreadable = $false; Error = ''; View = (New-Object 'System.Collections.Generic.Dictionary[string,object]') }
        if ($hubDir -ne '') {
            $got = @(Import-SwishHoldFile -File ([System.IO.Path]::Combine($hubDir, 'sso-hold.json')))
            if ($got.Count -gt 0) { $cur = $got[$got.Count - 1] }
        }
        if (-not ($cur -is [System.Collections.IDictionary])) { return }
        if ([bool]$cur['Unreadable'] -and -not $written) {
            # Neither read nor changed: what the hub does is NOT known - it keeps the last list it could read,
            # which may say ready. Reported as on hold (the safe side), with a reason that says it is unknown.
            if ($hold) { Add-SwishNote -Warning ('the sign-on hold list ' + [System.IO.Path]::Combine($hubDir, 'sso-hold.json') + ' could not be read or changed (' + (ConvertTo-SwishOneLine (Protect-SwishText ([string]$cur['Error']))) + '): SWiSH World may still sign people in to ' + $run.Name + ' (it keeps the last list it could read) although its sign-on route is not ready.') }
            else { Add-SwishNote -Warning ('the sign-on hold list ' + [System.IO.Path]::Combine($hubDir, 'sso-hold.json') + ' could not be read or changed (' + (ConvertTo-SwishOneLine (Protect-SwishText ([string]$cur['Error']))) + '): sign-on to ' + $run.Name + ' may stay on hold although its route is ready.') }
            $run.Hold = $true
            $run.HoldReason = 'the hold list could not be read - what SWiSH World does for ' + $run.Name + ' is not known'
            return
        }
        $view = $cur['View']
        $key = ConvertTo-SwishHubCode $code
        $entry = $null
        if ($view -is [System.Collections.Generic.Dictionary[string,object]] -and $key -ne '' -and $view.ContainsKey($key)) { $entry = $view[$key] }
        $flag = $null
        $listReason = ''
        if ($entry -is [System.Collections.IDictionary]) {
            $flag = Get-SwishMapValue $entry 'Ready' $null
            $listReason = [string](Get-SwishMapValue $entry 'Reason' '')
        }
        $real = -not (($flag -is [bool]) -and [bool]$flag)
        if ([bool]$cur['Unreadable']) { $real = $hold }      # written and read back by the writer; only this read failed
        if ($real -ne $hold) {
            if ($hold) { Add-SwishNote -Warning ('the sign-on hold list in ' + $hubDir + ' could not be updated: SWiSH World may still sign people in to ' + $run.Name + ' although its sign-on route is not ready.') }
            else { Add-SwishNote -Warning ('the sign-on hold list in ' + $hubDir + ' could not be updated: sign-on to ' + $run.Name + ' stays on hold although its route is ready.') }
        }
        $run.Hold = $real
        if ($real) {
            $why = $reason
            if (-not $written -and [bool]$cur['Exists']) {
                # the file was not changed: its own (older) reason is not the reason of this run
                $why = 'the sign-on hold list in ' + $hubDir + ' could not be updated'
                if ($listReason -ne '') { $why = $why + ' (it still says: ' + $listReason + ')' }
                elseif ($null -eq $entry) { $why = $why + ' (it has no entry for ' + $run.Name + ')' }
            } elseif ($written -and $listReason -ne '') { $why = $listReason }
            if ($why -eq '') { $why = 'the sign-on hold list in ' + $hubDir + ' does not say that ' + $run.Name + ' is ready' }
            $run.HoldReason = ConvertTo-SwishOneLine (Protect-SwishText $why)
        } else { $run.HoldReason = '' }
    } catch {
        Add-SwishNote -Warning ('the sign-on hold list could not be updated (' + (Get-SwishErrorInfo $_).Message + ').')
    }
}

# ---------------------------------------------------------------------------------------------------------------------
#  Roll-back (spec section 9)
# ---------------------------------------------------------------------------------------------------------------------

function Invoke-SwishRollback {
    # Brings the app back to the state of before this deploy after a failure, and states the REAL final state.
    # Every action stands alone (one that fails does not stop the others); the state reported at the end comes
    # only from checks made at the end: the service state and an HTTP request.
    #   R0  print what failed
    #   R1  release files that were copied are put back (Restore-SwishRelease)
    #   R2  saved builds / folders moved aside are put back (the service is stopped first)
    #   R3  the service: started again when it ran before the deploy; left stopped when it did not
    #   R4  health check -> ROLLED_BACK (exit 1) or DOWN (exit 2, with the commands to type)
    # Sign-on lines written to settings files stay (they do nothing without the route). Never throws.
    $run = Get-SwishRun
    $run.RollbackBegun = $true
    $step = [string]$run.FailedStep
    $why = [string]$run.Error
    $name = [string]$run.Name
    $service = [string]$run.Service
    $what = Format-SwishFailureText -Step $step -Why $why
    Write-SwishLine ''
    Write-SwishLine ('   FAIL - ' + $what)
    foreach ($line in @($run.ErrorPosition)) { Write-SwishLine ('          ' + [string]$line) }
    if ($run.PackagesInstalled) {
        Add-SwishNote -Warning ('npm install ran in this deploy and may have changed ' + [string]$run.PackagesFolder + ' (packages added, updated or removed) - node_modules is not part of the backup and is not put back. The running app keeps what it loaded; check the app after its next restart.')
    }

    # R1 - release files (also a merged "special" file the recipe wrote itself, spec addendum D7)
    $filesBack = $true
    $onlyFiles = -not ($run.AnythingChanged -or $run.PackagesInstalled -or $run.BuildBegun -or $run.ServiceTouched -or $run.StoppedByRun -or $run.StartedByRun -or $run.KilledOrphan -or $run.Builds.Count -gt 0 -or $run.Asides.Count -gt 0)
    $specialChanged = $false
    try { $specialChanged = [bool](Test-SwishSpecialChanged) } catch { $specialChanged = $true }
    if ($run.FilesCopyBegun -or $specialChanged) {
        Write-SwishLine '   Putting the files of before this deploy back ...'
        try { $got = @(Restore-SwishRelease -Root ([string]$run.Root) -BackupDir ([string]$run.BackupDir)); $filesBack = ($got.Count -gt 0 -and [bool]$got[$got.Count - 1]) }
        catch { $filesBack = $false; Add-SwishNote -Warning ('the files of before this deploy could not be put back (' + (Get-SwishErrorInfo $_).Message + '). Their copies are in ' + [System.IO.Path]::Combine([string]$run.BackupDir, 'files') + '.') }
        if ($onlyFiles -and $filesBack) {
            Set-SwishOutcome -State 'NOT_DEPLOYED' -Message ($what + '. The files this deploy had already changed were put back - nothing was changed.')
            return
        }
    }
    # FLOW-03: after a deploy that never finished, the state this run found is not "the previous version"
    $interrupted = ''
    try { $interrupted = [string](Get-SwishInterruptedNote) } catch { $interrupted = '' }
    if ($interrupted -eq '') { Write-SwishLine '   Rolling back to the previous version ...' }
    else { Write-SwishLine '   Rolling back to the state the app was in when this deploy began ...' }
    if (-not $run.PackageMode -and $run.StepsBegun) {
        Add-SwishNote 'this was a standalone run: the source files were copied by hand and were not rolled back - only the build output and the service were.'
    }

    # R2 - builds
    $buildsBack = $true
    $stoppedHere = $false
    if ($run.Builds.Count -gt 0 -or $run.Asides.Count -gt 0) {
        try {
            $state = Get-SwishServiceState -Name $service
            if ($state -ne 'STOPPED' -and $state -ne 'MISSING') {
                $stoppedHere = $true
                Stop-SwishService -Seconds ([int]$run.StopSeconds)
            }
        } catch { Write-SwishLine ('   (the service could not be stopped first: ' + (Get-SwishErrorInfo $_).Message + ')') }
        try { $got = @(Restore-SwishBuild); $buildsBack = ($got.Count -gt 0 -and [bool]$got[$got.Count - 1]) }
        catch { $buildsBack = $false; Add-SwishNote -Warning ('the previous build could not be put back (' + (Get-SwishErrorInfo $_).Message + '). Its saved copy is in ' + [string]$run.BackupDir + '.') }
    }

    # R3 - the service
    $shouldRun = ($run.ServiceWasRunning -or $run.KilledOrphan -or $run.AnsweredAtStart)
    $startedHere = $false
    if ($shouldRun) {
        try {
            $state = Get-SwishServiceState -Name $service
            if ($run.ServiceTouched -or $stoppedHere -or $state -ne 'RUNNING') {
                if ($state -ne 'STOPPED' -and $state -ne 'MISSING') {
                    try { Stop-SwishService -Seconds ([int]$run.StopSeconds) }
                    catch { Write-SwishLine ('   (stopping the service: ' + (Get-SwishErrorInfo $_).Message + ')') }
                }
                Start-SwishService -Seconds ([int]$run.StartSeconds)
                $startedHere = $true
            }
        } catch { Write-SwishLine ('   FAIL - ' + (Get-SwishErrorInfo $_).Message) }
    } else {
        try {
            $state = Get-SwishServiceState -Name $service
            if ($run.StartedByRun -and $state -ne 'STOPPED' -and $state -ne 'MISSING') { Stop-SwishService -Seconds ([int]$run.StopSeconds) }
        } catch { Write-SwishLine ('   (stopping the service: ' + (Get-SwishErrorInfo $_).Message + ')') }
    }

    # R4 - the real state decides
    $state = 'UNKNOWN'
    try { $state = Get-SwishServiceStateSure -Name $service } catch { $state = 'UNKNOWN' }
    $url = Get-SwishLocalUrl -Path ([string]$run.HealthPath)
    $restored = ($filesBack -and $buildsBack)
    $backup = ''
    if ([string]$run.BackupDir -ne '' -and [System.IO.Directory]::Exists([string]$run.BackupDir)) { $backup = [string]$run.BackupDir }
    $look = 'sc.exe query ' + (Format-SwishServiceArg $service)
    $start = 'sc.exe start ' + (Format-SwishServiceArg $service)
    if (-not $shouldRun) {
        if ($state -eq 'STOPPED') {
            Add-SwishNote ($service + ' was not running before this deploy and was left stopped.')
            $text = 'FAILED - ' + $name + ' was not running before this deploy and was left stopped; '
            if ($interrupted -ne '') {
                if ($restored) { $text = $text + 'the files and the build it had when this deploy began are back in place, but ' + $interrupted + '.' }
                else { $text = $text + 'not everything of before this deploy could be put back (see the warnings), and ' + $interrupted + '.' }
            }
            elseif ($restored) { $text = $text + 'the previous version is back in place.' } else { $text = $text + 'not everything of the previous version could be put back (see the warnings).' }
            Set-SwishOutcome -State 'ROLLED_BACK' -Message ($text + ' Failed at ' + $what) -Lines @(('To start it:   ' + $start))
            return
        }
        # It was not running before, but it is not stopped now: report it like an app that should run.
    }
    $answered = $false
    try {
        $wait = 0
        $watch = $null
        if ($state -eq 'RUNNING' -or $state -eq 'START_PENDING') {
            $wait = [int]$run.HealthSeconds
            $watch = New-SwishStartWatch
            Write-SwishLine ('   Waiting for ' + $name + ' to answer on ' + $url + ' (up to ' + $wait + ' s) ...')
        }
        $answered = [bool](Wait-SwishHttp -Url $url -Seconds $wait -Watch $watch)
        if ($null -ne $watch -and [string]$watch.Problem -ne '') { Write-SwishLine ('   ' + [string]$watch.Problem + ' - no need to wait any longer.') }
        if ($answered) {
            # Give a service that is still reporting START_PENDING a moment to settle.
            for ($i = 0; $i -lt 15; $i++) {
                $state = Get-SwishServiceStateSure -Name $service
                if ($state -ne 'START_PENDING') { break }
                Start-Sleep -Seconds 1
            }
        } else { $state = Get-SwishServiceStateSure -Name $service }
    } catch { $answered = $false }
    # The previous version that the roll-back started must stay up, too (it may crash on a database this
    # deploy already changed).
    $unsettled = ''
    if ($answered -and $state -eq 'RUNNING' -and $startedHere) {
        $owners = @()
        try { $owners = @(Get-SwishPortOwners -Port ([int]$run.Port)) } catch { $owners = @() }
        try { $unsettled = [string](Confirm-SwishSettled -Owners $owners) } catch { $unsettled = 'it could not be watched (' + (Get-SwishErrorInfo $_).Message + ')' }
        if ($unsettled -ne '') {
            try { $state = Get-SwishServiceStateSure -Name $service } catch { $state = 'UNKNOWN' }
            try { $answered = [bool](Wait-SwishHttp -Url $url -Seconds 0) } catch { $answered = $false }
        }
    }
    if ($answered -and $state -eq 'RUNNING' -and $unsettled -eq '') {
        if ($interrupted -ne '') {
            # FLOW-03: the state this run found may be what an interrupted deploy left - not "the previous version"
            if ($restored) {
                Write-SwishLine ('   OK - ' + $name + ' answers again with the files and the build it had when this deploy began.')
                Set-SwishOutcome -State 'ROLLED_BACK' -Message ('FAILED - ' + $name + ' is running again with the files and the build it had when this deploy began, but ' + $interrupted + '. Failed at ' + $what)
            } else {
                Set-SwishOutcome -State 'ROLLED_BACK' -Message ('FAILED - ' + $name + ' is running, but not everything of before this deploy could be put back (see the warnings), and ' + $interrupted + '. Failed at ' + $what)
            }
        } elseif ($restored) {
            Write-SwishLine ('   OK - ' + $name + ' answers again with the previous version.')
            # "nothing was changed for users" only when this run (roll-back included) never stopped or started the
            # service and it stayed RUNNING (recipe-HUB-fix-1, lead decision); otherwise how long it was unavailable
            # (the result's outageSeconds)
            $touched = ($run.ServiceTouched -or $run.StoppedByRun -or $run.StartedByRun -or $run.KilledOrphan -or $stoppedHere -or $startedHere)
            $outage = Get-SwishOutageSeconds
            if (-not $touched -and $null -ne $outage -and [int]$outage -eq 0) {
                Set-SwishOutcome -State 'ROLLED_BACK' -Message ('FAILED - nothing was changed for users: the previous version is running again. Failed at ' + $what)
            } elseif ($null -ne $outage -and [int]$outage -gt 0) {
                Set-SwishOutcome -State 'ROLLED_BACK' -Message ('FAILED - the previous version is running again (it was unavailable for about ' + [int]$outage + ' s). Failed at ' + $what)
            } elseif ($null -ne $outage -and -not $run.AnsweredAtStart) {
                Set-SwishOutcome -State 'ROLLED_BACK' -Message ('FAILED - the previous version is running again (it did not answer when this deploy began either). Failed at ' + $what)
            } else {
                Set-SwishOutcome -State 'ROLLED_BACK' -Message ('FAILED - the previous version is running again (it was unavailable during this deploy; for how long is not known). Failed at ' + $what)
            }
        } else {
            Set-SwishOutcome -State 'ROLLED_BACK' -Message ('FAILED - ' + $name + ' is running, but not everything of the previous version could be put back (see the warnings). Failed at ' + $what)
        }
        return
    }
    $head = 'FAILED and ' + $name + ' is NOT running.'
    if ($answered) { $head = 'FAILED and the Windows service ' + $service + ' is not running (state: ' + $state + '), although port ' + $run.Port + ' still answers.' }
    if ($unsettled -ne '') {
        $what0 = 'the previous version'
        if ($interrupted -ne '') { $what0 = 'the app' }
        $head = 'FAILED and ' + $name + ' does not stay up after the roll-back: ' + $what0 + ' answered, but ' + $unsettled + ' - ' + (Get-SwishExitingText) + '.'
    }
    $lines = @()
    $lines += ('What failed:           ' + $what)
    $lines += ('The service ' + $service + ' is ' + $state + '; ' + $url + ' ' + $(if ($answered) { 'answers' } else { 'does not answer' }) + '.')
    if (-not $run.AnsweredAtStart) { $lines += '(It did not answer before this deploy began either.)' }
    $lines += ('Look at the service:   ' + $look)
    $lines += ('Start it by hand:      ' + $start)
    if (-not $answered -and ($state -eq 'RUNNING' -or $state -eq 'START_PENDING')) {
        $lines += ('(The service reports ' + $state + ' but the app does not answer: stop it first with  sc.exe stop ' + (Format-SwishServiceArg $service) + '  and then start it. If it still does not answer, ' + (Get-SwishExitingText) + '.)')
    }
    if ($state -eq 'PAUSED') { $lines += ('(The service is PAUSED: ' + (Get-SwishExitingText) + '.)') }
    $text = $head + ' Look: ' + $look + ' - start: ' + $start
    if ($backup -ne '') {
        $lines += ('The files and the build of before this deploy are in: ' + $backup)
        $text = $text + ' - backup: ' + $backup
    }
    if ($interrupted -ne '') {
        # FLOW-03: the backup of THIS run holds the state it found; the one of before the interrupted deploy is named too
        $lines += @(Get-SwishInterruptedLines)
        $text = $text + ' - ' + $interrupted
    }
    Write-SwishLine ('   FAIL - ' + $name + ' did not come back after the roll-back.')
    Set-SwishOutcome -State 'DOWN' -Message ($text + '. Failed at ' + $what) -Lines $lines
}

function Resolve-SwishFailure {
    # A failure anywhere in a deploy: works out whether anything was changed and brings the run to its final
    # state - NOT_DEPLOYED / SKIPPED when nothing was changed, else through the roll-back. Never throws.
    param($ErrorRecord)
    $run = $script:Swish
    try {
        $info = Get-SwishErrorInfo $ErrorRecord
        $run.FailedStep = Get-SwishFailureLabel
        $run.InSteps = $false
        $run.Error = [string]$info.Message
        $run.ErrorPosition = @($info.Position)
        if (-not (Test-SwishAnyChange)) {
            if ([string]$info.State -eq 'SKIPPED') {
                Write-SwishLine ('   ' + $info.Message)
                Set-SwishOutcome -State 'SKIPPED' -Message ([string]$info.Message)
                return
            }
            $text = Format-SwishFailureText -Step ([string]$run.FailedStep) -Why ([string]$info.Message)
            if (-not $info.Shown) { Write-SwishLine ('   FAIL - ' + $text) }
            foreach ($line in @($info.Position)) { Write-SwishLine ('          ' + [string]$line) }
            if ($text -notmatch '(?i)(nothing|no settings file) was changed') { $text = $text.TrimEnd('.', ' ') + '. Nothing was changed.' }
            Set-SwishOutcome -State 'NOT_DEPLOYED' -Message $text
            return
        }
        Invoke-SwishRollback
    } catch {
        # The roll-back itself broke. Say so; what is reported still comes from a real check.
        $broke = 'unknown error'
        try { $broke = (Get-SwishErrorInfo $_).Message } catch { }
        $answered = $false
        $state = 'UNKNOWN'
        try { $state = Get-SwishServiceState -Name ([string]$run.Service) } catch { }
        try { $answered = [bool](Wait-SwishHttp -Url (Get-SwishLocalUrl -Path ([string]$run.HealthPath)) -Seconds 0) } catch { }
        $text = 'FAILED, and the roll-back stopped on an error (' + $broke + '). The service ' + $run.Service + ' is ' + $state + '. First failure: ' + $run.Error
        if ($answered -and $state -eq 'RUNNING') { Set-SwishOutcome -State 'ROLLED_BACK' -Message ($text + ' - the app answers, but check it.') }
        else { Set-SwishOutcome -State 'DOWN' -Message $text -Lines @(('Look at the service:   sc.exe query ' + (Format-SwishServiceArg ([string]$run.Service))), ('Start it by hand:      sc.exe start ' + (Format-SwishServiceArg ([string]$run.Service)))) }
    }
}

# ---------------------------------------------------------------------------------------------------------------------
#  The parts of a deploy
# ---------------------------------------------------------------------------------------------------------------------

function Get-SwishDeployLockName {
    # E1 - the name of the per-app mutex: Global\SwishWorldDeploy-<CODE>. In test mode only (laptop rehearsals,
    # several worlds on one computer), SWISH_TEST_MUTEX is added (characters other than A-Z a-z 0-9 _ . - become _)
    # so that two worlds deploying the same app do not block each other. The server never sets these variables.
    $run = $script:Swish
    $name = 'Global\SwishWorldDeploy-' + [string]$run.Code
    if (Test-SwishTestMode) {
        $extra = [string]$env:SWISH_TEST_MUTEX
        if ($extra -ne '') {
            if ($extra.Length -gt 100) { $extra = $extra.Substring(0, 100) }
            $name = $name + '-' + [regex]::Replace($extra, '[^A-Za-z0-9_.-]', '_')
        }
    }
    return $name
}

function Enter-SwishDeployLock {
    # E1 - one deploy per app at a time (Probe mode takes it too, spec addendum D2: a probe never writes over the
    # decision of a deploy that runs at the same moment). The named mutex, or $null when another run holds it.
    $run = $script:Swish
    $mutex = $null
    try { $mutex = New-Object System.Threading.Mutex -ArgumentList $false, (Get-SwishDeployLockName) }
    catch { return $null }
    $owned = $false
    try { $owned = [bool]$mutex.WaitOne(2000) }
    catch [System.Threading.AbandonedMutexException] { $owned = $true }
    catch { $owned = $false }
    if (-not $owned) { try { $mutex.Close() } catch { }; return $null }
    return $mutex
}

function Get-SwishMarkerPath {
    # <BackupRoot>\<CODE>\in-progress.json: written when a deploy begins to change the app (E5), removed at its end.
    $run = $script:Swish
    return [System.IO.Path]::Combine([System.IO.Path]::Combine([string]$run.BackupRoot, [string]$run.Code), 'in-progress.json')
}

function Get-SwishInterruptedFolders {
    # The backup folders named by interrupted-*.json in <BackupRoot>\<CODE> (deploys that never finished).
    $run = $script:Swish
    $base = [System.IO.Path]::Combine([string]$run.BackupRoot, [string]$run.Code)
    $folders = @()
    if (-not [System.IO.Directory]::Exists($base)) { return @() }
    foreach ($file in [System.IO.Directory]::GetFiles($base, 'interrupted-*.json')) {
        try {
            $data = Read-SwishJsonFile -Path $file
            $folder = [string](Get-SwishMapValue $data 'backupDir' '')
            if ($folder -ne '') { $folders += $folder }
        } catch { }
    }
    return $folders
}

function Get-SwishMarkerOwner {
    # The process id of the deploy that wrote a run marker when that process still runs (the same id AND the
    # same start time), else 0. Never throws.
    param($Data)
    try {
        if (-not ($Data -is [System.Collections.IDictionary])) { return 0 }
        $id = 0
        $ticks = [long]0
        try { $id = [int](Get-SwishMapValue $Data 'pid' 0) } catch { $id = 0 }
        try { $ticks = [long](Get-SwishMapValue $Data 'processStart' 0) } catch { $ticks = [long]0 }
        if ($id -le 0 -or $id -eq $PID -or $ticks -le 0) { return 0 }
        $other = [System.Diagnostics.Process]::GetProcessById($id)
        if ([Math]::Abs($other.StartTime.ToUniversalTime().Ticks - $ticks) -lt 20000000) { return $id }
    } catch { }
    return 0
}

function Get-SwishInterruptedRecords {
    # FLOW-03: every deploy of this app that never finished and that no deploy ending OK has followed yet - the
    # records interrupted-*.json in <BackupRoot>\<CODE> (oldest first), then in-progress.json when the deploy
    # that wrote it no longer runs (it is renamed in E5). Each: @{ File; When; Folder; WasRunning; New }.
    # Only reads. Never throws.
    $run = $script:Swish
    $records = @()
    try {
        if ([string]$run.BackupRoot -eq '' -or [string]$run.Code -eq '') { return @() }
        $base = [System.IO.Path]::Combine([string]$run.BackupRoot, [string]$run.Code)
        if (-not [System.IO.Directory]::Exists($base)) { return @() }
        $files = @()
        foreach ($file in [System.IO.Directory]::GetFiles($base, 'interrupted-*.json')) { $files += [string]$file }
        $files = @($files | Sort-Object)
        $marker = Get-SwishMarkerPath
        if ([System.IO.File]::Exists($marker)) { $files += [string]$marker }
        foreach ($file in $files) {
            $data = $null
            try { $data = Read-SwishJsonFile -Path $file } catch { $data = $null }
            $isNew = [string]::Equals($file, $marker, [System.StringComparison]::OrdinalIgnoreCase)
            if ($isNew -and (Get-SwishMarkerOwner $data) -gt 0) { continue }
            $record = @{ File = $file; When = ''; Folder = ''; WasRunning = $false; New = $isNew }
            if ($data -is [System.Collections.IDictionary]) {
                try { $record.When = [string](Get-SwishMapValue $data 'startedAt' '') } catch { }
                try { $record.Folder = [string](Get-SwishMapValue $data 'backupDir' '') } catch { }
                try { $record.WasRunning = [bool](Get-SwishMapValue $data 'serviceWasRunning' $false) } catch { $record.WasRunning = $false }
            }
            $records += $record
        }
    } catch { }
    return $records
}

function Get-SwishInterruptedWarning {
    # The WARNING about one record of Get-SwishInterruptedRecords.
    param($Record)
    $run = $script:Swish
    $when = [string]$Record.When
    if ($when -eq '') { $when = 'at an unknown time' } else { $when = 'at ' + $when }
    $folder = [string]$Record.Folder
    $text = 'an earlier deploy of ' + $run.Name + ' (begun ' + $when + ') was interrupted and never finished'
    if ($Record.New) { $text = $text + ' - it left no result. ' }
    else { $text = $text + ', and no deploy of ' + $run.Name + ' has ended OK since. ' }
    if ($folder -ne '' -and [System.IO.Directory]::Exists($folder)) { $text = $text + 'The files and the build of before that deploy are in ' + $folder + ' (kept until a deploy ends OK). ' }
    else { $text = $text + 'Its backup folder is not known or is gone. ' }
    if ($Record.New) { $text = $text + 'This run starts from the app as it is now (the record of that deploy is kept in ' + [System.IO.Path]::GetDirectoryName([string]$Record.File) + ' until a deploy ends OK).' }
    else { $text = $text + 'What is on the server now may still be what that deploy left; this run starts from the app as it is now (see ' + [string]$Record.File + ').' }
    return $text
}

function Show-SwishInterruptedRuns {
    # FLOW-03, at the start of E2 in EVERY deploy (also one that stops before anything is changed): a WARNING
    # for each deploy that never finished (killed, window closed, server restarted) and that no deploy ending OK
    # has followed - naming its backup folder - and whether the service ran before any of them (Invoke-SwishPrepare
    # applies that to R3/R4: the state at the start of THIS run may be the broken one). Only reads. Never throws.
    $run = $script:Swish
    $records = @()
    try { $records = @(Get-SwishInterruptedRecords) } catch { $records = @() }
    $run.InterruptedRuns = $records
    foreach ($record in $records) {
        try {
            $text = Get-SwishInterruptedWarning $record
            Add-SwishNote -Warning $text
            $run.InterruptedWarnings = @($run.InterruptedWarnings) + @($text)
        } catch { }
        if ($record.WasRunning) { $run.InterruptedWasRunning = $true }
    }
}

function Complete-SwishInterruptedRuns {
    # FLOW-03, at the end of a deploy that ended OK: the WARNINGS about deploys that never finished were true when
    # this run began, but this deploy replaced that state and was verified - they become one NOTE in the result
    # (Remove-SwishMarker then removes the records, and their backup folders are pruned like any other).
    $run = $script:Swish
    if ($run.Mode -ne 'Deploy' -or [string]$run.State -ne 'OK' -or @($run.InterruptedRuns).Count -eq 0) { return }
    $gone = @{}
    foreach ($text in @($run.InterruptedWarnings)) { $gone[(ConvertTo-SwishNoteText ([string]$text))] = $true }
    $kept = @()
    foreach ($line in @($run.Warnings)) { if (-not $gone.ContainsKey([string]$line)) { $kept += [string]$line } }
    $run.Warnings = $kept
    $count = @($run.InterruptedRuns).Count
    $what = 'an earlier deploy of ' + $run.Name + ' that never finished was'
    if ($count -gt 1) { $what = [string]$count + ' earlier deploys of ' + $run.Name + ' that never finished were' }
    Add-SwishNote ($what + ' reported when this run began; this deploy ended OK and was verified, so their records are removed and their backup folders are cleaned up like any other from now on.')
}

function Get-SwishInterruptedNote {
    # FLOW-03, for the roll-back texts: '' when no deploy of this app was left unfinished, else what the restored
    # state may be and where the files and the build of before the first such deploy are.
    $run = $script:Swish
    $records = @($run.InterruptedRuns)
    if ($records.Count -eq 0) { return '' }
    $text = 'an earlier deploy of ' + $run.Name + ' was interrupted and never finished (see the warnings), so this may not be the version of before that deploy'
    foreach ($record in $records) {
        $folder = [string]$record.Folder
        if ($folder -ne '' -and [System.IO.Directory]::Exists($folder)) { return ($text + ' - the files and the build of before that deploy are in ' + $folder) }
    }
    return ($text + ' - its backup folder is not known or is gone')
}

function Get-SwishInterruptedLines {
    # FLOW-03, for the lines of a DOWN result: one line per deploy left unfinished whose backup folder is there.
    $lines = @()
    foreach ($record in @($script:Swish.InterruptedRuns)) {
        $folder = [string]$record.Folder
        if ($folder -eq '' -or -not [System.IO.Directory]::Exists($folder)) { continue }
        $when = [string]$record.When
        if ($when -eq '') { $when = 'an unknown time' }
        $lines += ('The files and the build of before the interrupted deploy (begun at ' + $when + ') are in: ' + $folder)
    }
    return $lines
}

function Test-SwishInterruptedRun {
    # E5, before the backup folder of this run is made: a marker left by a deploy that never finished is renamed
    # to interrupted-<time>.json, so its backup folder is kept until a deploy ends OK. Show-SwishInterruptedRuns
    # already gave the WARNING in E2; a marker that appeared only after that gets it here. Nothing is restored
    # automatically. A marker of a deploy that is still running stops this run.
    $run = $script:Swish
    $path = Get-SwishMarkerPath
    if (-not [System.IO.File]::Exists($path)) { return }
    $data = $null
    try { $data = Read-SwishJsonFile -Path $path } catch { $data = $null }
    $owner = Get-SwishMarkerOwner $data
    if ($owner -gt 0) { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ('another deploy of ' + $run.Name + ' is still running (process ' + $owner + ', see ' + $path + '). Nothing was changed.')) }
    $base = [System.IO.Path]::GetDirectoryName($path)
    $stamp = Format-SwishStamp -When (Get-Date) -Format 'yyyyMMdd-HHmmss'
    $target = [System.IO.Path]::Combine($base, ('interrupted-' + $stamp + '.json'))
    $n = 1
    while ([System.IO.File]::Exists($target)) { $n++; $target = [System.IO.Path]::Combine($base, ('interrupted-' + $stamp + '-' + $n + '.json')) }
    try { [System.IO.File]::Move($path, $target) }
    catch { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ('the marker ' + $path + ' of an earlier deploy that never finished could not be renamed (' + (Get-SwishErrorInfo $_).Message + '). Nothing was changed.')) }
    $shown = $null
    foreach ($record in @($run.InterruptedRuns)) {
        if ($record.New -and [string]::Equals([string]$record.File, $path, [System.StringComparison]::OrdinalIgnoreCase)) { $shown = $record }
    }
    if ($null -ne $shown) { $shown.File = $target; $shown.New = $false; return }
    $record = @{ File = $path; When = ''; Folder = ''; WasRunning = $false; New = $true }
    if ($data -is [System.Collections.IDictionary]) {
        try { $record.When = [string](Get-SwishMapValue $data 'startedAt' '') } catch { }
        try { $record.Folder = [string](Get-SwishMapValue $data 'backupDir' '') } catch { }
        try { $record.WasRunning = [bool](Get-SwishMapValue $data 'serviceWasRunning' $false) } catch { $record.WasRunning = $false }
    }
    $text = Get-SwishInterruptedWarning $record
    Add-SwishNote -Warning $text
    $run.InterruptedWarnings = @($run.InterruptedWarnings) + @($text)
    $record.File = $target
    $record.New = $false
    $run.InterruptedRuns = @($run.InterruptedRuns) + @($record)
    if ($record.WasRunning -and -not $run.ServiceWasRunning) {
        $run.InterruptedWasRunning = $true
        $run.ServiceWasRunning = $true
        Add-SwishNote ($run.Service + ' was running before the interrupted deploy: if this run fails, the roll-back starts it again.')
    }
}

function Write-SwishMarker {
    # E5: the marker of this run (who, when, its backup folder, the state of the service at its start). A run
    # that cannot write it goes on with a WARNING.
    $run = $script:Swish
    $path = Get-SwishMarkerPath
    try {
        $ticks = [long]0
        try { $ticks = [long]([System.Diagnostics.Process]::GetCurrentProcess().StartTime.ToUniversalTime().Ticks) } catch { $ticks = [long]0 }
        $data = New-Object System.Collections.Specialized.OrderedDictionary
        $data['code'] = [string]$run.Code
        $data['pid'] = [int]$PID
        $data['processStart'] = [string]$ticks
        $data['startedAt'] = Format-SwishStamp -When ([DateTime]$run.StartedAt)
        $data['backupDir'] = [string]$run.BackupDir
        $data['serviceStateAtStart'] = [string]$run.ServiceStateAtStart
        $data['serviceWasRunning'] = [bool]$run.ServiceWasRunning
        $data['answeredAtStart'] = [bool]$run.AnsweredAtStart
        Write-SwishFileAtomic -Path $path -Bytes ((New-Object System.Text.UTF8Encoding -ArgumentList $false).GetBytes((ConvertTo-SwishJson $data) + "`n"))
        $run.Marker = $path
    } catch {
        Add-SwishNote -Warning ('the marker ' + $path + ' could not be written (' + (Get-SwishErrorInfo $_).Message + '): if this run is interrupted, the next one cannot tell.')
    }
}

function Remove-SwishMarker {
    # The end of a run: its marker goes; after a run that ended OK, also the records of interrupted deploys (their
    # backup folders are pruned like any other from then on).
    $run = $script:Swish
    if ([string]$run.Marker -ne '') {
        try { if ([System.IO.File]::Exists([string]$run.Marker)) { [System.IO.File]::Delete([string]$run.Marker) } }
        catch { Write-SwishLine ('   WARNING - the marker ' + $run.Marker + ' could not be removed (' + (Get-SwishErrorInfo $_).Message + '): the next run will call this one interrupted.') }
        $run.Marker = ''
    }
    if ($run.Mode -eq 'Deploy' -and [string]$run.State -eq 'OK' -and [string]$run.BackupRoot -ne '' -and [string]$run.Code -ne '') {
        $base = [System.IO.Path]::Combine([string]$run.BackupRoot, [string]$run.Code)
        try {
            if ([System.IO.Directory]::Exists($base)) {
                foreach ($file in [System.IO.Directory]::GetFiles($base, 'interrupted-*.json')) { try { [System.IO.File]::Delete($file) } catch { } }
            }
        } catch { }
    }
}

function New-SwishBackupDir {
    # E5 - <BackupRoot>\<CODE>\<yyyyMMdd-HHmmss> for this run. Before that only the 3 newest run folders of
    # this app are kept.
    $run = $script:Swish
    $base = [System.IO.Path]::Combine([string]$run.BackupRoot, [string]$run.Code)
    # FILES-08: the backups must not be the app folder, hold it, or lie inside it - the clean-up of old run folders
    # would delete app folders named like run folders, and a restore would treat backups as app files.
    $rootFull = ''
    $baseFull = ''
    try { $rootFull = ([string](ConvertTo-SwishFullPath ([string]$run.Root))).TrimEnd('\'); $baseFull = ([string](ConvertTo-SwishFullPath $base)).TrimEnd('\') } catch { }
    if ($rootFull -ne '' -and $baseFull -ne '') {
        $same = [string]::Equals($rootFull, $baseFull, [System.StringComparison]::OrdinalIgnoreCase)
        $holds = $rootFull.StartsWith($baseFull + '\', [System.StringComparison]::OrdinalIgnoreCase)
        $inside = $baseFull.StartsWith($rootFull + '\', [System.StringComparison]::OrdinalIgnoreCase)
        if ($same -or $holds -or $inside) {
            $where = 'is the app folder'
            if ($holds) { $where = 'holds the app folder ' + $rootFull }
            if ($inside) { $where = 'lies inside the app folder ' + $rootFull }
            throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ('the backup folder ' + $baseFull + ' ' + $where + ' - choose a BackupRoot outside the app folder. Nothing was changed.'))
        }
    }
    try { if (-not [System.IO.Directory]::Exists($base)) { [void][System.IO.Directory]::CreateDirectory($base) } }
    catch { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ('the backup folder ' + $base + ' could not be created (' + (Get-SwishErrorInfo $_).Message + '). Nothing was changed.')) }
    try {
        $old = @()
        foreach ($dir in [System.IO.Directory]::GetDirectories($base)) {
            $leaf = [System.IO.Path]::GetFileName($dir)
            if ($leaf -match '^[0-9]{8}-[0-9]{6}(-[0-9]+)?\z') { $old += $leaf }
        }
        $old = @($old | Sort-Object -Descending)
        # The backup folder of an interrupted deploy stays until a deploy ends OK (Test-SwishInterruptedRun).
        $kept = @(Get-SwishInterruptedFolders)
        for ($i = 3; $i -lt $old.Count; $i++) {
            $gone = [System.IO.Path]::Combine($base, [string]$old[$i])
            $protected = $false
            foreach ($folder in $kept) { if ([string]::Equals(([string]$folder).TrimEnd('\'), $gone, [System.StringComparison]::OrdinalIgnoreCase)) { $protected = $true; break } }
            if ($protected) { continue }
            try { Remove-SwishTree -Path $gone } catch { Add-SwishNote ('the old backup folder ' + $gone + ' could not be removed (' + (Get-SwishErrorInfo $_).Message + ').') }
        }
    } catch { }
    $stamp = Format-SwishStamp -When ([DateTime]$run.StartedAt) -Format 'yyyyMMdd-HHmmss'
    $folder = [System.IO.Path]::Combine($base, $stamp)
    $n = 1
    while ([System.IO.Directory]::Exists($folder) -or [System.IO.File]::Exists($folder)) {
        $n++
        $folder = [System.IO.Path]::Combine($base, ($stamp + '-' + $n))
    }
    try { [void][System.IO.Directory]::CreateDirectory($folder) }
    catch { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ('the backup folder ' + $folder + ' could not be created (' + (Get-SwishErrorInfo $_).Message + '). Nothing was changed.')) }
    $run.BackupDir = $folder
}

function Remove-SwishEmptyBackupDir {
    # A run that saved nothing leaves no backup folder behind (it would push a real backup out of "the 3 newest").
    $run = $script:Swish
    $folder = [string]$run.BackupDir
    if ($folder -eq '' -or -not [System.IO.Directory]::Exists($folder)) { $run.BackupDir = ''; return }
    $info = Get-SwishTreeInfo -Path $folder
    $empty = ([int]$info.Files -eq 0)
    if (-not $empty -and [int]$info.Files -eq 1 -and $null -ne $run.Plan -and @($run.Plan.Entries).Count -eq 0 -and [System.IO.File]::Exists([System.IO.Path]::Combine($folder, 'state.json'))) { $empty = $true }
    if (-not $empty) {
        # A run that changed nothing and whose folder holds only state.json and copies under files\ that are, byte
        # for byte, the live files (the saved "special" .env of a run that had nothing to do, or the first copies of
        # a backup that stopped on a file it could not read) saved nothing that is not still in the app folder.
        $any = $true
        try { $any = [bool](Test-SwishAnyChange) } catch { $any = $true }
        if (-not $any) { $empty = Test-SwishBackupRedundant -Folder $folder }
    }
    if (-not $empty) { return }
    foreach ($entry in @($run.Asides)) { if (-not $entry.Absent -and -not $entry.Restored) { return } }
    Remove-SwishTree -Path $folder
    $run.BackupDir = ''
}

function Test-SwishBackupRedundant {
    # True when every file of a run's backup folder is its state.json or a copy <folder>\files\<rel> whose live file
    # <Root>\<rel> has exactly the same bytes (no junction or link inside). False when anything else is there or
    # cannot be compared.
    param([string]$Folder)
    $run = $script:Swish
    $root = ConvertTo-SwishFullPath ([string]$run.Root)
    $base = ConvertTo-SwishFullPath $Folder
    if ($root -eq '' -or $base -eq '') { return $false }
    try {
        foreach ($dir in [System.IO.Directory]::GetDirectories($base, '*', [System.IO.SearchOption]::AllDirectories)) {
            if (Test-SwishReparsePoint -Path $dir) { return $false }
        }
        foreach ($file in [System.IO.Directory]::GetFiles($base, '*', [System.IO.SearchOption]::AllDirectories)) {
            $rel = $file.Substring($base.Length).TrimStart([char]'\')
            if ([string]::Equals($rel, 'state.json', [System.StringComparison]::OrdinalIgnoreCase)) { continue }
            if (-not $rel.StartsWith('files\', [System.StringComparison]::OrdinalIgnoreCase)) { return $false }
            $live = [System.IO.Path]::Combine($root, $rel.Substring(6))
            if (-not [System.IO.File]::Exists($live)) { return $false }
            if ((Get-SwishSha256 -Path $live) -ne (Get-SwishSha256 -Path $file)) { return $false }
        }
    } catch { return $false }
    return $true
}

function Invoke-SwishPreflight {
    # E0 - PowerShell version, administrator rights (not in test mode), the app folder.
    $run = $script:Swish
    $major = 0
    try { $major = [int]$PSVersionTable.PSVersion.Major } catch { $major = 0 }
    if ($major -lt 3) { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ('this deploy needs Windows PowerShell 3.0 or newer (this is version ' + $major + '). Nothing was changed.')) }
    if (-not $run.TestMode -and -not (Test-SwishAdministrator)) {
        throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message 'this deploy must be run as administrator (right-click the .bat file, "Run as administrator"). Nothing was changed.')
    }
    $run.HoldWanted = $true
    if (-not [System.IO.Directory]::Exists([string]$run.Root)) {
        throw (New-SwishFailure -State 'SKIPPED' -Message ('the folder ' + $run.Root + ' does not exist on this server: ' + $run.Name + ' is not installed here. Nothing to do.'))
    }
}

function Invoke-SwishPrepare {
    # E2 - E4: the service (and its pre-flight health check), the secret, the manifest and the server-file
    # check. Nothing is changed in here, and no code of the recipe runs in here.
    $run = $script:Swish
    # FLOW-03 - deploys of this app that never finished (WARNING in every deploy until one ends OK)
    Show-SwishInterruptedRuns
    # E2 - which service, and how it was before the deploy
    $run.Phase = 'service'
    $run.ServiceLookedFor = $true
    $found = Resolve-SwishService
    if ([string]$found.Problem -ne '') { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ([string]$found.Problem)) }
    $run.Service = [string]$found.Name
    $run.App['Service'] = [string]$found.Name
    if ([string]$found.Note -ne '') { Add-SwishNote ([string]$found.Note) }
    $state = Get-SwishServiceState -Name ([string]$run.Service)
    $run.ServiceStateAtStart = $state
    $run.ServiceWasRunning = ($state -eq 'RUNNING' -or $state -eq 'START_PENDING' -or $state -eq 'PAUSED' -or $state -eq 'UNKNOWN')
    $http = Invoke-SwishHttpGet -Url (Get-SwishLocalUrl -Path ([string]$run.HealthPath)) -TimeoutSec 3
    $run.AnsweredAtStart = [bool]$http.Answered
    $answers = 'does not answer'
    if ($run.AnsweredAtStart) { $answers = 'answers' }
    Write-SwishLine ('   Service: ' + $run.Service + ' is ' + $state + '; port ' + $run.Port + ' ' + $answers + '.')
    if (-not $run.ServiceWasRunning) { Add-SwishNote ($run.Service + ' was not running when this deploy began (state: ' + $state + ').') }
    if ($run.InterruptedWasRunning -and -not $run.ServiceWasRunning) {
        # FLOW-03: the state at the start of THIS run may be what an interrupted deploy left
        $run.ServiceWasRunning = $true
        Add-SwishNote ($run.Service + ' was running before the interrupted deploy: if this run fails, the roll-back starts it again.')
    }

    # E2b - pre-flight health (spec addendum D3): a service that runs must give an HTTP answer on the port of the
    # recipe. When it does not, the port in the recipe is probably wrong, and the deploy would stop a working
    # app and then fail its own final check. A stopped service is not checked.
    if (($state -eq 'RUNNING' -or $state -eq 'START_PENDING') -and -not $run.AnsweredAtStart) {
        $url = Get-SwishLocalUrl -Path ([string]$run.HealthPath)
        Write-SwishLine ('   Waiting for ' + $url + ' to answer (up to ' + $run.HealthSeconds + ' s) ...')
        if (-not (Wait-SwishHttp -Url $url -Seconds ([int]$run.HealthSeconds))) {
            throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ($run.Service + ' is running but nothing answers on port ' + $run.Port + ' - the port in this recipe may be wrong or the app is still starting; nothing was changed'))
        }
        $run.AnsweredAtStart = $true
        Write-SwishLine ('   OK - ' + $run.Name + ' answers on port ' + $run.Port + '.')
    }

    # E3 - the sign-on secret
    if ([string]$run.Handoff -ne '') {
        $run.Phase = 'secret'
        $secret = Get-SwishSecret
        Write-SwishLine ('   Sign-on secret: found (' + $secret.Length + ' characters, not shown).')
    }

    # E4 - the release: manifest, package, server-file check
    $manifest = $null
    if ($run.PackageMode) {
        $run.Phase = 'check'
        $manifest = Read-SwishManifest -Path ([string]$run.Manifest) -Code ([string]$run.Code)
        $run.ManifestData = $manifest
        try { $run.ManifestId = [string](Get-SwishManifestId -Manifest $manifest) } catch { $run.ManifestId = '' }
        Test-SwishPackage -Manifest $manifest -Package ([string]$run.Package)
        $label = [string]$manifest.Release
        if ($label -eq '') { $label = 'this release' }
        Write-SwishLine ('   Release: ' + $label + ', ' + @($manifest.Files).Count + ' file(s) in ' + $run.Package + '.')
        if (-not $manifest.Check) {
            Write-SwishLine '   (the files of this part are not compared with the server before the copy)'
        } elseif ($run.Force) {
            Add-SwishNote 'FORCE was used: the server files were not compared with this release before they were replaced. Their previous content is in the backup folder.'
        } else {
            $check = Test-SwishRelease -Manifest $manifest -Root ([string]$run.Root)
            if (-not $check.Ok) {
                $conflicts = @($check.Conflicts)
                Write-SwishLine ('   FAIL - ' + $conflicts.Count + ' file(s) on the server are not what this release expects:')
                $shown = 0
                foreach ($conflict in $conflicts) {
                    if ($shown -ge 200) { Write-SwishLine ('      ... and ' + ($conflicts.Count - $shown) + ' more'); break }
                    Write-SwishLine ('      ' + [string]$conflict.Path + '  -  ' + [string]$conflict.Reason)
                    $shown++
                }
                Write-SwishLine '   Nothing was changed. Send this list to Claude.'
                Write-SwishLine ('   After a review, DEPLOY-ALL.bat FORCE ' + $run.Code + ' copies the release anyway (the server files are backed up first).')
                $first = [string]$conflicts[0].Path + ' (' + [string]$conflicts[0].Reason + ')'
                throw (New-SwishFailure -State 'NOT_DEPLOYED' -Shown -Message ([string]$conflicts.Count + ' server file(s) are not what this release expects, for example ' + $first + '. Nothing was changed. Send the list to Claude; DEPLOY-ALL.bat FORCE ' + $run.Code + ' copies anyway.'))
            }
            Write-SwishLine ('   OK - the server files are as expected: ' + @($check.ToUpdate).Count + ' to update, ' + @($check.New).Count + ' new, ' + @($check.Done).Count + ' already this release.')
        }
    }
}

function Invoke-SwishPreCheck {
    # D10 (spec addendum) - App.PreCheck, the app's own checks: after E4 (the manifest is loaded and checked)
    # and before E5 (nothing on the server was changed yet, no backup folder exists yet). It must only LOOK.
    # Stop-SwishDeploy '<message>' or any error in it: NOT_DEPLOYED, "<message> - nothing was changed".
    # Code of the RECIPE runs in here: every local variable is named $sw... (see the top of this part).
    $swRun = $script:Swish
    if ($null -eq $swRun.PreCheck) { return }
    $swRun.Phase = 'precheck'
    Write-SwishLine ''
    Write-SwishLine 'Checks before anything is changed ...'
    try {
        $swDone = $false
        # $swLeft stays $true only when the block was left without an error: "exit" in the recipe, Ctrl+C, the
        # window closed (Invoke-SwishDeployCore handles that in its finally).
        $swLeft = $true
        $swRun.InPreCheck = $true
        try {
            do { $null = & $swRun.PreCheck; $swDone = $true } while ($false)
            $swLeft = $false
        } catch { $swLeft = $false; throw }
        finally {
            $swRun.InPreCheck = $false
            if ($swLeft) { $swRun.LeftIn = 'App.PreCheck' }
        }
        if (-not $swDone) { throw (New-SwishFailure -Message 'the PreCheck of the recipe used "break" or "continue" outside a loop (an error in the recipe)') }
    } catch {
        $swInfo = Get-SwishErrorInfo $_
        $swText = ([string]$swInfo.Message).Trim().TrimEnd('.', ' ')
        if ($swText -eq '') { $swText = 'the checks of the recipe failed' }
        if ($swText -notmatch '(?i)nothing was changed') { $swText = $swText + ' - nothing was changed' }
        Write-SwishLine ('   FAIL - ' + $swText)
        foreach ($swLine in @($swInfo.Position)) { Write-SwishLine ('          ' + [string]$swLine) }
        throw (New-SwishFailure -State 'NOT_DEPLOYED' -Shown -Message $swText)
    }
    Write-SwishLine '   OK'
}

function Invoke-SwishCopy {
    # E5 - the backup folder of this run; in package mode the backup and the copy of the release files.
    $run = $script:Swish
    $run.Phase = 'backup'
    Test-SwishInterruptedRun
    New-SwishBackupDir
    Write-SwishMarker
    if ($run.PackageMode) {
        $manifest = $run.ManifestData
        $run.Phase = 'copy'
        Write-SwishLine ''
        Write-SwishLine 'Copying the release files ...'
        $plan = Backup-SwishRelease -Manifest $manifest -Root ([string]$run.Root) -BackupDir ([string]$run.BackupDir)
        $run.Plan = $plan
        $saved = [int]$plan.Replace + [int]$plan.Retire
        if ($saved -gt 0) { Write-SwishLine ('   Backup: ' + $saved + ' server file(s) saved in ' + [System.IO.Path]::Combine([string]$run.BackupDir, 'files') + '.') }
        $copy = Copy-SwishRelease -Manifest $manifest -Package ([string]$run.Package) -Root ([string]$run.Root) -Plan $plan
        $run.CopyResult = $copy
        $text = '   OK - ' + $copy.Copied + ' file(s) copied and verified'
        if ([int]$copy.Same -gt 0) { $text = $text + ', ' + $copy.Same + ' were already this release' }
        if ([int]$copy.Retired -gt 0) { $text = $text + ', ' + $copy.Retired + ' old file(s) removed' }
        Write-SwishLine ($text + '.')
    }
}

function Get-SwishLastSuccessPath {
    # D8: <BackupRoot>\<CODE>\last-success.json - which release of this app last ended OK (package mode).
    $run = $script:Swish
    return [System.IO.Path]::Combine([System.IO.Path]::Combine([string]$run.BackupRoot, [string]$run.Code), 'last-success.json')
}

function Write-SwishLastSuccess {
    # D8: records the release of a deploy that ended OK in package mode. Throws on a problem (the caller warns).
    $run = $script:Swish
    if ([string]$run.ManifestId -eq '') { throw (New-SwishFailure -Message 'the release of this run could not be identified') }
    $release = ''
    if ($run.ManifestData -is [System.Collections.IDictionary]) { $release = [string](Get-SwishMapValue $run.ManifestData 'Release' '') }
    $data = New-Object System.Collections.Specialized.OrderedDictionary
    $data['code'] = [string]$run.Code
    $data['release'] = $release
    $data['manifestId'] = [string]$run.ManifestId
    $data['finishedAt'] = Format-SwishStamp -When (Get-Date)
    $path = Get-SwishLastSuccessPath
    $folder = [System.IO.Path]::GetDirectoryName($path)
    if (-not [System.IO.Directory]::Exists($folder)) { [void][System.IO.Directory]::CreateDirectory($folder) }
    Write-SwishFileAtomic -Path $path -Bytes ((New-Object System.Text.UTF8Encoding -ArgumentList $false).GetBytes((ConvertTo-SwishJson $data) + "`n"))
}

function Get-SwishSkipBlocker {
    # D8: '' when every condition for "already deployed - nothing to do" holds, else the first one that does not.
    $run = $script:Swish
    if (-not $run.PackageMode) { return 'this is a standalone run (no release package)' }
    if ($run.Force) { return 'FORCE was used' }
    if ([string]$run.ManifestId -eq '') { return 'the release could not be identified' }
    $path = Get-SwishLastSuccessPath
    if (-not [System.IO.File]::Exists($path)) { return ('no earlier deploy of ' + $run.Name + ' that ended OK is recorded in ' + $path) }
    $last = $null
    try { $last = Read-SwishJsonFile -Path $path } catch { return ('the record ' + $path + ' could not be read (' + (Get-SwishErrorInfo $_).Message + ')') }
    if (-not ($last -is [System.Collections.IDictionary])) { return ('the record ' + $path + ' is not valid') }
    if (([string](Get-SwishMapValue $last 'code' '')).ToUpperInvariant() -cne [string]$run.Code -or [string](Get-SwishMapValue $last 'manifestId' '') -cne [string]$run.ManifestId) {
        return 'the last deploy that ended OK was another release'
    }
    if ($null -eq $run.CopyResult) { return 'the release files were not compared in this run' }
    if ([int]$run.CopyResult.Copied -gt 0) { return ([string]$run.CopyResult.Copied + ' file(s) of the release were copied in this run') }
    if ([int]$run.CopyResult.Retired -gt 0) { return ([string]$run.CopyResult.Retired + ' old file(s) were removed in this run') }
    if ($run.SettingsChanged) { return 'a settings file was changed in this run' }
    if ($run.PackagesInstalled) { return 'packages were installed in this run' }
    $special = $true
    try { $special = [bool](Test-SwishSpecialChanged) } catch { $special = $true }
    if ($run.AnythingChanged -or $run.FilesCopyBegun -or $run.BuildBegun -or $run.ServiceTouched -or $run.StoppedByRun -or $run.StartedByRun -or $run.KilledOrphan -or $run.Builds.Count -gt 0 -or $run.Asides.Count -gt 0 -or $special) {
        return 'something of the app was already changed in this run'
    }
    $state = Get-SwishServiceState -Name ([string]$run.Service)
    if ($state -ne 'RUNNING') { return ('the service ' + $run.Service + ' is ' + $state) }
    if ([string]$run.Handoff -ne '') {
        $answer = Test-SwishHandoff -Url (Get-SwishLocalUrl -Path ([string]$run.Handoff)) -TimeoutSec 5
        if ([string]$answer.State -ne 'READY') { return ('the sign-on route of the running ' + $run.Name + ' is not ready (' + [string]$answer.State + ': ' + [string]$answer.Detail + ')') }
    } else {
        $http = Invoke-SwishHttpGet -Url (Get-SwishLocalUrl -Path ([string]$run.HealthPath)) -TimeoutSec 5
        if (-not $http.Answered) { return ($run.Name + ' does not answer on port ' + $run.Port) }
    }
    return ''
}

function Skip-SwishIfCurrent {
    # D8 (spec addendum): used in -Steps after the cheap steps that change nothing when all is in place
    # (settings, packages) and before the first step with downtime. When this release is already deployed and
    # working (see Get-SwishSkipBlocker), every remaining step is skipped; the final check and the success tail
    # run as usual and the result says "already deployed - nothing to do". Without this command nothing is
    # ever skipped.
    $run = Get-SwishRun
    if (-not $run.InSteps) { throw (New-SwishFailure -Message 'Skip-SwishIfCurrent can only be used inside the -Steps block of Invoke-SwishDeploy (an error in the recipe)') }
    if ($run.StepRunning) { throw (New-SwishFailure -Message ('Skip-SwishIfCurrent must stand between two steps, not inside the step "' + [string]$run.Step + '" (an error in the recipe)')) }
    if ($run.SkipRest) { return }
    Write-SwishLine ''
    Write-SwishLine 'Checking whether this release is already deployed and working ...'
    $blocker = 'unknown'
    try { $blocker = [string](Get-SwishSkipBlocker) } catch { $blocker = 'the check stopped on an error (' + (Get-SwishErrorInfo $_).Message + ')' }
    if ($blocker -ne '') {
        Write-SwishLine ('   Going on with every step: ' + (ConvertTo-SwishOneLine (Protect-SwishText $blocker)) + '.')
        return
    }
    $run.SkipRest = $true
    $run.Skipped = $true
    Write-SwishLine ('   Yes - this release is in place, nothing had to be changed and ' + $run.Name + ' answers: the remaining steps are skipped.')
}

function Invoke-SwishSteps {
    # E6 - runs the recipe's -Steps block. Each Step command prints "[n/N] title ..." and runs its block.
    $swRun = $script:Swish
    $swBlock = $swRun.Steps
    $swCount = 0
    try {
        $swFound = $swBlock.Ast.FindAll({ param($swNode) (($swNode -is [System.Management.Automation.Language.CommandAst]) -and ([string]$swNode.GetCommandName() -eq 'Step')) }, $false)
        $swCount = @($swFound).Count
    } catch { $swCount = 0 }
    $swRun.StepCount = $swCount
    $swRun.StepIndex = 0
    $swRun.Step = ''
    $swRun.StepRunning = $false
    $swRun.Phase = 'steps'
    $swRun.StepsBegun = $true
    $swRun.InSteps = $true
    $swDone = $false
    $swLeft = $true
    # The loop only catches a "break" or "continue" a recipe uses outside a loop (it would end the whole script).
    try {
        do { $null = & $swBlock; $swDone = $true } while ($false)
        $swLeft = $false
    } catch { $swLeft = $false; throw }
    finally { if ($swLeft -and [string]$swRun.LeftIn -eq '') { $swRun.LeftIn = 'the -Steps block, outside a step' } }
    $swRun.InSteps = $false
    if (-not $swDone) { throw (New-SwishFailure -Message 'the recipe used "break" or "continue" outside a loop (an error in the recipe)') }
}

function Step {
    # One step of a recipe (only inside -Steps):  Step '<title>' { ... }
    # Prints "[n/N] <title> ...", runs the block; whatever the block writes to the pipeline is thrown away.
    # The first error in a block stops the deploy and starts the roll-back.
    param([Parameter(Position = 0)][string]$SwishStepTitle = '', [Parameter(Position = 1)]$SwishStepBlock = $null)
    $swRun = Get-SwishRun
    if (-not $swRun.InSteps) { throw (New-SwishFailure -Message 'Step can only be used inside the -Steps block of Invoke-SwishDeploy (an error in the recipe)') }
    if ($swRun.StepRunning) { throw (New-SwishFailure -Message ('the step "' + $SwishStepTitle + '" is inside another step (an error in the recipe)')) }
    $swRun.StepIndex = [int]$swRun.StepIndex + 1
    if ([int]$swRun.StepIndex -gt [int]$swRun.StepCount) { $swRun.StepCount = [int]$swRun.StepIndex }
    $swRun.Step = $SwishStepTitle
    if ($swRun.SkipRest) {
        # Skip-SwishIfCurrent found this release already deployed and working (spec addendum D8).
        if (-not ($SwishStepBlock -is [scriptblock])) { throw (New-SwishFailure -Message ('the step "' + $SwishStepTitle + '" has no script block (an error in the recipe)')) }
        Write-SwishLine ('[' + $swRun.StepIndex + '/' + $swRun.StepCount + '] ' + $SwishStepTitle + ' ... skipped - already deployed')
        return
    }
    $swRun.StepRunning = $true
    Write-SwishLine ''
    Write-SwishLine ('[' + $swRun.StepIndex + '/' + $swRun.StepCount + '] ' + $SwishStepTitle + ' ...')
    if (-not ($SwishStepBlock -is [scriptblock])) { throw (New-SwishFailure -Message 'this step has no script block (an error in the recipe)') }
    $swDone = $false
    $swLeft = $true
    try {
        do { $null = & $SwishStepBlock; $swDone = $true } while ($false)
        $swLeft = $false
    } catch { $swLeft = $false; throw }
    finally { if ($swLeft -and [string]$swRun.LeftIn -eq '') { $swRun.LeftIn = 'the step "' + $SwishStepTitle + '"' } }
    if (-not $swDone) { throw (New-SwishFailure -Message 'the step used "break" or "continue" outside a loop (an error in the recipe)') }
    $swRun.StepRunning = $false
}

function Invoke-SwishVerification {
    # E7 - the final check. The service must be RUNNING (it is started when it is not, and restarted when files
    # or settings changed after its last start); then the sign-on route must be READY (apps with a Handoff) or
    # the app must answer on its health URL. App.Verify replaces that last part. Any failure rolls back.
    $swRun = $script:Swish
    $swRun.Phase = 'verify'
    $swRun.Step = 'Final check'
    Write-SwishLine ''
    Write-SwishLine 'Final check ...'
    $swState = Get-SwishServiceState -Name ([string]$swRun.Service)
    if ($swRun.ChangedSinceStart -and $swState -ne 'STOPPED') {
        Write-SwishLine '   Files or settings changed after the service was last started: restarting it so that it runs this release.'
        Restart-SwishService -StopSeconds ([int]$swRun.StopSeconds) -StartSeconds ([int]$swRun.StartSeconds)
    } elseif ($swState -ne 'RUNNING') {
        Start-SwishService -Seconds ([int]$swRun.StartSeconds)
    }
    if ($null -ne $swRun.Verify) {
        $swDone = $false
        $swLeft = $true
        try {
            do { $null = & $swRun.Verify; $swDone = $true } while ($false)
            $swLeft = $false
        } catch { $swLeft = $false; throw }
        finally { if ($swLeft -and [string]$swRun.LeftIn -eq '') { $swRun.LeftIn = 'App.Verify (the final check)' } }
        if (-not $swDone) { throw (New-SwishFailure -Message 'the recipe''s own check used "break" or "continue" outside a loop (an error in the recipe)') }
    } elseif ([string]$swRun.Handoff -ne '') {
        try { Confirm-SwishHandoff -Seconds ([int]$swRun.ProbeSeconds) }
        catch {
            $swHinted = Add-SwishExitingHint -ErrorRecord $_
            if ($null -eq $swHinted) { throw }
            throw $swHinted
        }
    } else {
        $swUrl = Get-SwishLocalUrl -Path ([string]$swRun.HealthPath)
        Write-SwishLine ('   Waiting for ' + $swUrl + ' to answer ...')
        $swWatch = New-SwishStartWatch
        if (-not (Wait-SwishHttp -Url $swUrl -Seconds ([int]$swRun.HealthSeconds) -Watch $swWatch)) {
            if ([string]$swWatch.Problem -ne '') { throw (New-SwishFailure -Message ([string]$swWatch.Problem + ' (' + $swUrl + ' had not answered)')) }
            $swFailure = New-SwishFailure -Message ($swRun.Name + ' did not answer on ' + $swUrl + ' within ' + $swRun.HealthSeconds + ' s')
            $swHinted = Add-SwishExitingHint -ErrorRecord $swFailure
            if ($null -ne $swHinted) { throw $swHinted }
            throw $swFailure
        }
        Write-SwishLine ('   OK - ' + $swRun.Name + ' answers on ' + $swUrl + '.')
    }
    # The processes that listen on the port right after the first good answer (Confirm-SwishSettled).
    $swOwners = @()
    try { $swOwners = @(Get-SwishPortOwners -Port ([int]$swRun.Port)) } catch { $swOwners = @() }
    # The check above passed: the app answers (the outage of this run, if any, is over - App.Verify does not say
    # when exactly, so this is the latest moment).
    Close-SwishOutage
    $swState = Get-SwishServiceStateSure -Name ([string]$swRun.Service)
    if ($swState -ne 'RUNNING') {
        Open-SwishOutage
        throw (New-SwishFailure -Message ('the Windows service ' + $swRun.Service + ' is not RUNNING at the end of the deploy (state: ' + $swState + ')'))
    }
    # An app that answers once and exits a few seconds later is not deployed (it was started by this run).
    if ($swRun.StartedByRun) {
        $swProblem = Confirm-SwishSettled -Owners $swOwners -Handoff:($null -eq $swRun.Verify -and [string]$swRun.Handoff -ne '')
        if ($swProblem -ne '') {
            Open-SwishOutage
            throw (New-SwishFailure -Message ($swRun.Name + ' answered, but ' + $swProblem + ': ' + (Get-SwishExitingText)))
        }
    }
}

function Add-SwishExitingHint {
    # A failure of the final check while the service reports RUNNING and nothing listens on the app's port: the
    # app most likely exits right after each start (NSSM starts it again). The same failure with that hint added,
    # or $null when there is nothing to add.
    param($ErrorRecord)
    $info = Get-SwishErrorInfo $ErrorRecord
    $run = Get-SwishRun
    $hint = ''
    # the failure already says that the app does not run and where to look (Test-SwishStartWatch)
    if (([string]$info.Message).Contains('see the service''s error log')) { return $null }
    try {
        $state = Get-SwishServiceStateSure -Name ([string]$run.Service)
        if ($state -eq 'PAUSED') { $hint = ' (the service is PAUSED: ' + (Get-SwishExitingText) + ')' }
        elseif ($state -eq 'RUNNING' -and @(Get-SwishPortOwners -Port ([int]$run.Port)).Count -eq 0) {
            $hint = ' (the service reports RUNNING, but nothing listens on port ' + $run.Port + ': ' + (Get-SwishExitingText) + ')'
        }
    } catch { $hint = '' }
    if ($hint -eq '') { return $null }
    if ($info.Shown) { return (New-SwishFailure -Shown -Message ([string]$info.Message + $hint)) }
    return (New-SwishFailure -Message ([string]$info.Message + $hint))
}

function Confirm-SwishSettled {
    # An app that answers once and exits a few seconds later is not "up". After its first good answer it is
    # watched for App.SettleSeconds (0 = not watched): the service must stay RUNNING, and at the end the app must
    # still answer (with -Handoff: the sign-on route still READY) and a process that listened on the port at the
    # first answer (-Owners) must still listen - when NSSM starts a crashed app again, that process changes.
    # Returns '' when it stayed up, else what went wrong (one phrase).
    param([int[]]$Owners = @(), [switch]$Handoff)
    $run = Get-SwishRun
    $seconds = [int]$run.SettleSeconds
    if ($seconds -le 0) { return '' }
    $service = [string]$run.Service
    Write-SwishLine ('   Watching ' + $run.Name + ' for ' + $seconds + ' s: it must stay up ...')
    $started = [DateTime]::UtcNow
    $deadline = $started.AddSeconds($seconds)
    while ([DateTime]::UtcNow -lt $deadline) {
        Start-Sleep -Milliseconds 1000
        $state = Get-SwishServiceState -Name $service
        if ($state -eq 'STOPPED' -or $state -eq 'STOP_PENDING' -or $state -eq 'PAUSED' -or $state -eq 'MISSING') {
            return ('the service ' + $service + ' was ' + $state + ' ' + [int][Math]::Ceiling(([DateTime]::UtcNow - $started).TotalSeconds) + ' s later')
        }
    }
    $state = Get-SwishServiceStateSure -Name $service
    if ($state -ne 'RUNNING') { return ('the service ' + $service + ' was ' + $state + ' ' + $seconds + ' s later') }
    if ($Handoff) {
        $probe = Test-SwishHandoff -Url (Get-SwishLocalUrl -Path ([string]$run.Handoff)) -TimeoutSec 5
        Set-SwishHandoffLocal -Probe $probe
        if ([string]$probe.State -ne 'READY') { return ('its sign-on route answered ' + [string]$probe.State + ' (' + [string]$probe.Detail + ') ' + $seconds + ' s later') }
    } else {
        $url = Get-SwishLocalUrl -Path ([string]$run.HealthPath)
        $http = Invoke-SwishHttpGet -Url $url -TimeoutSec 5
        if (-not $http.Answered) { return ('it did not answer on ' + $url + ' any more ' + $seconds + ' s later') }
    }
    $now = @()
    try { $now = @(Get-SwishPortOwners -Port ([int]$run.Port)) } catch { $now = @() }
    if (@($Owners).Count -gt 0 -and $now.Count -gt 0) {
        $same = $false
        foreach ($id in $now) { if (@($Owners) -contains $id) { $same = $true; break } }
        if (-not $same) {
            return ('the process that answered (' + (@($Owners) -join ', ') + ') is gone and process ' + ($now -join ', ') + ' listens on port ' + $run.Port + ' now (the app was started again)')
        }
    }
    Write-SwishLine ('   OK - ' + $run.Name + ' stays up.')
    return ''
}

function Complete-SwishSuccess {
    # E8 - the success tail. Nothing in here can turn success into failure; every problem becomes a note or a
    # warning. Public check -> hold list -> git.
    $run = $script:Swish
    $text = 'deployed and verified'
    if ([string]$run.Handoff -ne '') { $text = 'deployed and verified: the sign-on route answers (' + $run.HandoffLocalDetail + ')' }
    if ($run.Skipped) { $text = 'already deployed - nothing to do' }
    Set-SwishOutcome -State 'OK' -Message ($text + '.')
    if ($run.PackageMode) {
        # D8: the record that lets the next run of this same release skip its steps.
        try { Write-SwishLastSuccess }
        catch { Add-SwishNote -Warning ('the record ' + (Get-SwishLastSuccessPath) + ' of this deploy could not be written (' + (Get-SwishErrorInfo $_).Message + '): the next run of this release goes through every step again.') }
    }
    if ([string]$run.Handoff -ne '') {
        Update-SwishReady
        if ($run.Hold) { Set-SwishOutcome -State 'OK' -Message ($text + '. Sign-on through SWiSH World stays on hold: ' + $run.HoldReason + '.') }
    }
    if ($null -ne $run.Git) {
        try {
            Write-SwishLine ''
            Write-SwishLine 'Git ...'
            $out = @(Invoke-SwishGitCommit)
            $status = ''
            if ($out.Count -gt 0 -and $null -ne $out[$out.Count - 1]) { $status = ConvertTo-SwishOneLine (Protect-SwishText ([string]$out[$out.Count - 1])) }
            $run.GitStatus = $status
            if ($status -ne '') { Write-SwishLine ('   Git: ' + $status) }
        } catch {
            Add-SwishNote -Warning ('git: the git step stopped on an error (' + (Get-SwishErrorInfo $_).Message + '). The deploy itself is not affected.')
        }
    }
}

function Get-SwishResultData {
    # The result of the run as an ordered dictionary (spec 4.3).
    $run = $script:Swish
    $service = New-Object System.Collections.Specialized.OrderedDictionary
    $service['name'] = [string]$run.Service
    $service['state'] = [string]$run.ServiceStateNow
    $detail = [string]$run.HandoffLocalDetail
    if ([string]$run.HandoffPublicDetail -ne '') {
        if ($detail -ne '') { $detail = 'local: ' + $detail + '; public: ' + [string]$run.HandoffPublicDetail }
        else { $detail = 'public: ' + [string]$run.HandoffPublicDetail }
    }
    $handoff = New-Object System.Collections.Specialized.OrderedDictionary
    $handoff['local'] = [string]$run.HandoffLocal
    $handoff['public'] = [string]$run.HandoffPublic
    $handoff['detail'] = $detail
    # Spec addendum D13: committed = the sign-on files are in a commit GitHub has; pushed = this run pushed it.
    $git = New-Object System.Collections.Specialized.OrderedDictionary
    $git['committed'] = $false
    $git['pushed'] = $false
    $git['note'] = ''
    $gitResult = $run['GitResult']
    if ($gitResult -is [System.Collections.IDictionary]) {
        $git['committed'] = [bool]$gitResult['Committed']
        $git['pushed'] = [bool]$gitResult['Pushed']
        $git['note'] = [string]$gitResult['Note']
    }
    $result = New-Object System.Collections.Specialized.OrderedDictionary
    $result['code'] = [string]$run.Code
    $result['name'] = [string]$run.Name
    $result['mode'] = [string]$run.Mode
    $result['state'] = [string]$run.State
    $result['exitCode'] = [int]$run.ExitCode
    $result['message'] = [string]$run.Message
    $result['failedStep'] = [string]$run.FailedStep
    $result['error'] = [string]$run.Error
    $result['service'] = $service
    $result['handoff'] = $handoff
    $result['hold'] = [bool]$run.Hold
    $result['holdReason'] = [string]$run.HoldReason
    $result['git'] = $git
    $result['notes'] = @($run.Notes)
    $result['warnings'] = @($run.Warnings)
    $result['backupDir'] = [string]$run.BackupDir
    $result['startedAt'] = Format-SwishStamp -When ([DateTime]$run.StartedAt)
    $result['seconds'] = [int][Math]::Round(((Get-Date) - [DateTime]$run.StartedAt).TotalSeconds)
    # whole seconds the app did not answer because of this run; 0 = never made unavailable; null = not known
    $result['outageSeconds'] = Get-SwishOutageSeconds
    return $result
}

function Complete-SwishRun {
    # E9 - the real state at the end, the hold list after a failure, the result file, the banner.
    # Never throws; nothing in here changes the exit code.
    $run = $script:Swish
    try {
        if ([string]$run.State -eq '') {
            $changed = $true
            try { $changed = [bool](Test-SwishAnyChange) } catch { $changed = $true }
            if ($changed) { Set-SwishOutcome -State 'DOWN' -Message 'the deploy stopped without a result after it had begun to change the app. Check the app and its service by hand.' }
            else { Set-SwishOutcome -State 'NOT_DEPLOYED' -Message 'the deploy stopped before it began. Nothing was changed.' }
        }
    } catch { }
    try {
        if ([string]$run.Service -ne '') { $run.ServiceStateNow = Get-SwishServiceState -Name ([string]$run.Service) }
        elseif ($run.ServiceLookedFor) { $run.ServiceStateNow = 'MISSING' }
        else { $run.ServiceStateNow = 'UNKNOWN' }
        if ($run.Mode -eq 'Deploy' -and $run.State -eq 'OK' -and $run.ServiceStateNow -ne 'RUNNING') {
            # Verified a moment ago, but not running now: the app is down - never report that as OK.
            $run.ServiceStateNow = Get-SwishServiceStateSure -Name ([string]$run.Service)
            if ($run.ServiceStateNow -ne 'RUNNING') {
                $service = [string]$run.Service
                $look = 'sc.exe query ' + (Format-SwishServiceArg $service)
                $start = 'sc.exe start ' + (Format-SwishServiceArg $service)
                $lines = @(('Look at the service:   ' + $look), ('Start it by hand:      ' + $start))
                if ([string]$run.BackupDir -ne '') { $lines += ('The files and the build of before this deploy are in: ' + [string]$run.BackupDir) }
                Set-SwishOutcome -State 'DOWN' -Message ('the deploy was verified, but ' + $service + ' is ' + $run.ServiceStateNow + ' at the end of the run: ' + $run.Name + ' is NOT running. Look: ' + $look + ' - start: ' + $start) -Lines $lines
            }
        }
    } catch { }
    try { Complete-SwishInterruptedRuns } catch { }
    try {
        if ($run.Mode -eq 'Deploy' -and $run.State -ne 'OK' -and $run.HoldWanted -and [string]$run.Handoff -ne '') { Update-SwishReady -Probe }
    } catch { }
    try { Remove-SwishEmptyBackupDir } catch { }
    try {
        Write-SwishLine ''
        Write-SwishLine ('=== RESULT: ' + $run.Name + ' - ' + $run.State + ' ===')
        Write-SwishLine ('   ' + $run.Message)
        foreach ($line in @($run.Lines)) { Write-SwishLine ('   ' + [string]$line) }
        if ([string]$run.Service -ne '') { Write-SwishLine ('   Service ' + $run.Service + ': ' + $run.ServiceStateNow) }
        if ([string]$run.Handoff -ne '' -and $run.HoldWanted) {
            if ($run.Hold) { Write-SwishLine ('   Sign-on through SWiSH World: on hold - ' + $run.HoldReason) }
            elseif ([string]$run.HandoffLocal -eq 'READY') { Write-SwishLine '   Sign-on through SWiSH World: on' }
        }
        if (@($run.Warnings).Count -gt 0) { Write-SwishLine ('   Warnings: ' + @($run.Warnings).Count + ' (see above)') }
        if ([string]$run.BackupDir -ne '') { Write-SwishLine ('   Backup folder of this run: ' + $run.BackupDir) }
    } catch { }
    try {
        if ([string]$run.ResultFile -ne '') {
            $json = Protect-SwishText (ConvertTo-SwishJson (Get-SwishResultData))
            $folder = [System.IO.Path]::GetDirectoryName([string]$run.ResultFile)
            if (-not [string]::IsNullOrEmpty($folder) -and -not [System.IO.Directory]::Exists($folder)) { [void][System.IO.Directory]::CreateDirectory($folder) }
            Write-SwishFileAtomic -Path ([string]$run.ResultFile) -Bytes ((New-Object System.Text.UTF8Encoding -ArgumentList $false).GetBytes($json + "`n"))
        }
    } catch {
        Write-SwishLine ('   WARNING - the result file ' + $run.ResultFile + ' could not be written (' + (Get-SwishErrorInfo $_).Message + ').')
    }
    try { Remove-SwishMarker } catch { }
    $run.Completed = $true
}

function Invoke-SwishProbeMode {
    # Probe mode: changes nothing in the app. Asks the local sign-on route once, applies the ready rule of
    # addendum D2 (Update-SwishReady: with the public check when the local route is ready) to the gate file,
    # writes the result. State OK, exit code 0.
    param([string]$Problem = '')
    $run = $script:Swish
    Write-SwishLine ''
    Write-SwishLine ('=== ' + $run.Name + ' (' + $run.Code + ') - sign-on check ===')
    if ($Problem -ne '') {
        Write-SwishLine ('   FAIL - the recipe is not valid: ' + $Problem)
        Set-SwishOutcome -State 'NOT_DEPLOYED' -Message ('the recipe is not valid: ' + $Problem + '. Nothing was changed.')
        Complete-SwishRun
        return
    }
    try {
        $found = Resolve-SwishService
        if ([string]$found.Name -ne '') { $run.Service = [string]$found.Name }
        $run.ServiceLookedFor = $true
    } catch { }
    if ([string]$run.Handoff -eq '') {
        Set-SwishOutcome -State 'OK' -Message 'this app has no sign-on route to check.'
        Complete-SwishRun
        return
    }
    $run.HoldWanted = $true
    $mutex = Enter-SwishDeployLock
    if ($null -eq $mutex) {
        # a deploy of this app runs at this moment: it decides the sign-on state (its answer is newer than ours)
        $run.HoldWanted = $false
        Add-SwishNote ('a deploy of ' + $run.Name + ' is running at this moment - it decides the sign-on state; this check did not change the sign-on hold list.')
        $view = Read-SwishHold -HubDir ([string]$run.HubDir)
        $entry = $null
        if ($view.Contains([string]$run.Code)) { $entry = $view[[string]$run.Code] }
        $run.Hold = -not ($null -ne $entry -and [bool]$entry['Ready'])
        $run.HoldReason = ''
        if ($run.Hold) {
            $run.HoldReason = 'the sign-on hold list does not say that ' + $run.Name + ' is ready'
            if ($null -ne $entry -and [string]$entry['Reason'] -ne '') { $run.HoldReason = ConvertTo-SwishOneLine (Protect-SwishText ([string]$entry['Reason'])) }
        }
        Set-SwishOutcome -State 'OK' -Message ('not checked: a deploy of ' + $run.Name + ' is running at this moment and decides the sign-on state. Nothing was changed.')
        Complete-SwishRun
        return
    }
    try {
        try {
            $answer = Test-SwishHandoff -Url (Get-SwishLocalUrl -Path ([string]$run.Handoff)) -TimeoutSec 5
            Set-SwishHandoffLocal -Probe $answer
            Write-SwishLine ('   Local sign-on route: ' + $answer.State + ' (' + $answer.Detail + ')')
            Update-SwishReady
        } catch { Add-SwishNote -Warning ('the sign-on route could not be checked (' + (Get-SwishErrorInfo $_).Message + ').') }
        if ($run.Hold) { Set-SwishOutcome -State 'OK' -Message ('sign-on route checked: ' + $run.HandoffLocal + ' - sign-on through SWiSH World is on hold: ' + $run.HoldReason + '.') }
        else { Set-SwishOutcome -State 'OK' -Message ('sign-on route checked: ' + $run.HandoffLocal + ' (' + $run.HandoffLocalDetail + ').') }
        Complete-SwishRun
    } finally {
        try { $mutex.ReleaseMutex() } catch { }
        try { $mutex.Close() } catch { }
    }
}

function Invoke-SwishDeployCore {
    # All of Invoke-SwishDeploy. The exit code is left in $script:Swish.ExitCode.
    param($SwishApp = $null, [string]$SwishMode = 'Deploy', [string]$SwishPackage = '', [string]$SwishManifest = '',
          [string]$SwishResultFile = '', [bool]$SwishForce = $false, $SwishSteps = $null)
    $swProblem = Initialize-SwishRun -App $SwishApp -Mode $SwishMode -Package $SwishPackage -Manifest $SwishManifest -ResultFile $SwishResultFile -Force $SwishForce -Steps $SwishSteps
    $swRun = $script:Swish
    if ($swRun.Mode -eq 'Describe') {
        $swInfo = New-Object System.Collections.Specialized.OrderedDictionary
        foreach ($swKey in @('Code', 'Name', 'Root', 'Service', 'Port', 'Handoff', 'PublicUrl')) { $swInfo[$swKey] = $swRun[$swKey] }
        if ($swProblem -ne '') { $swInfo['Error'] = $swProblem; $swRun.State = 'NOT_DEPLOYED'; $swRun.ExitCode = 3 }
        else { $swRun.State = 'OK'; $swRun.ExitCode = 0 }
        Write-SwishLine (ConvertTo-SwishJson $swInfo -Compact)
        return
    }
    if ($swRun.Mode -eq 'Probe') { Invoke-SwishProbeMode -Problem $swProblem; return }

    $swMutex = $null
    $swVerified = $false
    try {
        try {
            $swTitle = [string]$swRun.Name
            if ($swTitle -eq '') { $swTitle = 'SWiSH World' }
            Write-SwishLine ''
            Write-SwishLine ('=== ' + $swTitle + ' (' + $swRun.Code + ') - deploy ===')
            if ($swProblem -ne '') { throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ('the recipe is not valid: ' + $swProblem + '. Nothing was changed.')) }
            Write-SwishLine ('   Folder: ' + $swRun.Root)
            if ($swRun.PackageMode) { Write-SwishLine ('   Release files are copied from ' + $swRun.Package + '; a failure puts everything back.') }
            else { Write-SwishLine '   Standalone run: the source files are already in place. A roll-back covers the build output and the service, not source files.' }
            Invoke-SwishPreflight
            $swMutex = Enter-SwishDeployLock
            if ($null -eq $swMutex) {
                $swRun.HoldWanted = $false
                # the per-app lock is also taken by a sign-on check (Probe mode, addendum D2)
                throw (New-SwishFailure -State 'NOT_DEPLOYED' -Message ('another deploy or sign-on check of ' + $swRun.Name + ' is running. Nothing was changed.'))
            }
            Invoke-SwishPrepare
            Invoke-SwishPreCheck
            Invoke-SwishCopy
            Invoke-SwishSteps
            Invoke-SwishVerification
            $swVerified = $true
        } catch {
            Resolve-SwishFailure -ErrorRecord $_
        }
        if ($swVerified) {
            # E8 can never turn a verified deploy into a failure.
            try { Complete-SwishSuccess }
            catch {
                $swText = 'unknown error'
                try { $swText = (Get-SwishErrorInfo $_).Message } catch { }
                if ([string]$swRun.State -ne 'OK') { Set-SwishOutcome -State 'OK' -Message 'deployed and verified.' }
                Add-SwishNote -Warning ('a step after the verified deploy stopped on an error (' + $swText + '). The deploy itself is not affected.')
            }
        }
    } finally {
        if (-not $swRun.Completed) {
            # No result yet: the run was left without an error - "exit" in code of the recipe, Ctrl+C (the
            # pipeline was stopped) or the window being closed. It is brought to its end like a failure.
            if ([string]$swRun.State -eq '') { try { Resolve-SwishInterruption } catch { } }
            Complete-SwishRun
        }
        if ($null -ne $swMutex) {
            try { $swMutex.ReleaseMutex() } catch { }
            try { $swMutex.Close() } catch { }
        }
        # The process exit code must say what the result says (an "exit" in the recipe would give its own number).
        if ($swRun.Interrupted) { exit ([int]$swRun.ExitCode) }
    }
}

function Resolve-SwishInterruption {
    # A deploy that was left without an error and without a result ("exit" in code of the recipe, Ctrl+C, the
    # window closed): the same end as a failure - NOT_DEPLOYED when nothing was changed yet, else the roll-back.
    # When the roll-back itself was interrupted, the real state is reported (DOWN unless the app runs and
    # answers). Never throws.
    $run = $script:Swish
    $run.Interrupted = $true
    $text = 'the deploy was interrupted'
    if ([string]$run.LeftIn -ne '') { $text = $text + ' in ' + [string]$run.LeftIn + ' ("exit" in the recipe - an error in the recipe -, Ctrl+C or the window was closed)' }
    else { $text = $text + ' (Ctrl+C, the window was closed, or "exit" in the recipe)' }
    try {
        if ($run.RollbackBegun) {
            $service = [string]$run.Service
            $state = 'UNKNOWN'
            $answered = $false
            try { $state = Get-SwishServiceStateSure -Name $service } catch { $state = 'UNKNOWN' }
            try { $answered = [bool](Wait-SwishHttp -Url (Get-SwishLocalUrl -Path ([string]$run.HealthPath)) -Seconds 0) } catch { $answered = $false }
            Write-SwishLine ('   FAIL - the roll-back was interrupted.')
            $message = 'FAILED, and the roll-back was interrupted (' + $text + '). The service ' + $service + ' is ' + $state + '. First failure: ' + (Format-SwishFailureText -Step ([string]$run.FailedStep) -Why ([string]$run.Error))
            $lines = @(('Look at the service:   sc.exe query ' + (Format-SwishServiceArg $service)), ('Start it by hand:      sc.exe start ' + (Format-SwishServiceArg $service)))
            if ([string]$run.BackupDir -ne '') { $lines += ('The files and the build of before this deploy are in: ' + [string]$run.BackupDir) }
            try { $lines += @(Get-SwishInterruptedLines) } catch { }
            if ($answered -and $state -eq 'RUNNING') { Set-SwishOutcome -State 'ROLLED_BACK' -Message ($message + ' - the app answers, but check it.') -Lines $lines }
            else { Set-SwishOutcome -State 'DOWN' -Message $message -Lines $lines }
            return
        }
        Resolve-SwishFailure -ErrorRecord (New-SwishFailure -Message $text)
    } catch {
        Set-SwishOutcome -State 'DOWN' -Message ('FAILED: ' + $text + ', and it could not be brought to an end. Check the app and its service by hand.')
    }
}

function Invoke-SwishDeploy {
    # The engine. A recipe ends with:  exit (Invoke-SwishDeploy -App $app -Mode $Mode ... -Steps { ... })
    #   -App          the hashtable that describes the app (Code, Name, Root, Service, Port, Handoff, ...)
    #   -Mode         Deploy (default) | Probe (check the sign-on route, update the hold list, change nothing)
    #                 | Describe (print one JSON line that describes the app)
    #   -Package      package mode: the folder the release files are copied from   } both or
    #   -Manifest     package mode: the manifest of the release (JSON)              } neither
    #   -ResultFile   where the result JSON is written
    #   -Force        skip the server-file check
    #   -Steps        the script block with the Step commands
    # Returns the exit code: 0 OK, 1 ROLLED_BACK, 2 DOWN, 3 NOT_DEPLOYED, 4 SKIPPED. Writes nothing else to
    # the pipeline.
    param($App = $null, [string]$Mode = 'Deploy', [string]$Package = '', [string]$Manifest = '', [string]$ResultFile = '',
          [switch]$Force, $Steps = $null)
    $swCode = 3
    try {
        $null = Invoke-SwishDeployCore -SwishApp $App -SwishMode $Mode -SwishPackage $Package -SwishManifest $Manifest -SwishResultFile $ResultFile -SwishForce ([bool]$Force) -SwishSteps $Steps
        if ($null -ne $script:Swish) { $swCode = [int]$script:Swish.ExitCode }
    } catch {
        # Nothing should ever arrive here. If it does, never claim success.
        $swText = 'unknown error'
        try { $swText = (Get-SwishErrorInfo $_).Message } catch { }
        try { Write-SwishLine ('   FAIL - the deploy stopped on an unexpected error: ' + $swText) } catch { }
        $swCode = 3
        try { if ($null -ne $script:Swish -and (Test-SwishAnyChange)) { $swCode = 2 } } catch { $swCode = 2 }
        try {
            if ($null -ne $script:Swish -and -not $script:Swish.Completed) {
                if ($swCode -eq 2) { Set-SwishOutcome -State 'DOWN' -Message ('the deploy stopped on an unexpected error after changes had begun (' + $swText + '). Check the app and its service by hand.') }
                else { Set-SwishOutcome -State 'NOT_DEPLOYED' -Message ('the deploy stopped on an unexpected error (' + $swText + '). Nothing was changed.') }
                Complete-SwishRun
            }
        } catch { }
    }
    return $swCode
}

# =====================================================================================================================
#  SECTION: GIT AND THE SIGN-ON GATE FILE
#  The git step (SPEC section 10 as changed by SPEC-ADDENDUM D13) and the hub's gate file sso-hold.json (SPEC
#  section 11 as changed by SPEC-ADDENDUM D1). Functions only:
#      Invoke-SwishGitCommit      commits the sign-on files of a release in the app's git checkout and pushes them;
#                                 a commit that cannot reach GitHub is taken back again (D13). Result for the result
#                                 JSON: $script:Swish.GitResult = @{ Committed; Pushed; Note; Commit }
#      Update-SwishHold           marks ONE app code ready / not ready in the hub's gate file
#      Read-SwishHold             what the hub decides from that file: CODE -> @{ Ready; Reason; Since }
#  Rules kept everywhere in this section:
#    * nothing here can fail a deploy: every problem becomes one NOTE or WARNING, never an exception;
#    * no git command can wait for input: prompts are switched off and every call has a 60 second limit
#      (Get-SwishGitTimeLimit; only the test hook SWISH_TEST_GIT_TIMEOUT shortens it); when git itself stops
#      answering, no further git command is tried (the step ends with one WARNING after one minute, not after one
#      minute per command);
#    * the secret is never on a command line, in a note or on the screen (the secret guard hands it to git in a
#      temporary file that is deleted again; all text taken from git is cleaned before it is shown);
#    * test mode (addendum D15): a checkout whose remote is not on this computer is left alone (nothing is sent).
# =====================================================================================================================

# ---------------------------------------------------------------------------------------------------------------------
#  Git: small helpers
# ---------------------------------------------------------------------------------------------------------------------

function ConvertTo-SwishSafeText {
    # One safe ASCII line made from foreign text (git output, exception messages): no sign-in data of a URL,
    # never the secret, no control characters, limited length.
    param([string]$Text, [string]$Secret = '', [int]$Max = 220)
    if ($null -eq $Text) { return '' }
    $t = [string]$Text
    if ($Secret -and $Secret.Length -ge 4) { $t = $t.Replace($Secret, '(secret hidden)') }
    $t = [regex]::Replace($t, '(?i)\b([a-z][a-z0-9+.\-]*://)[^/@\s''"]*@', '$1')
    $sb = New-Object System.Text.StringBuilder
    foreach ($ch in $t.ToCharArray()) {
        $c = [int]$ch
        if ($c -ge 32 -and $c -le 126) { [void]$sb.Append($ch) }
        elseif ($c -eq 9 -or $c -eq 10 -or $c -eq 13) { [void]$sb.Append(' ') }
        else { [void]$sb.Append('?') }
    }
    $t = ([regex]::Replace($sb.ToString(), ' {2,}', ' ')).Trim()
    if ($Max -gt 3 -and $t.Length -gt $Max) { $t = $t.Substring(0, $Max - 3) + '...' }
    return $t
}

function ConvertTo-SwishArgument {
    # One command-line argument, quoted by the Windows rules (backslashes before a quote are doubled).
    param([string]$Value)
    if ($null -eq $Value) { $Value = '' }
    if ($Value -ne '' -and $Value -notmatch '[\s"]') { return $Value }
    $v = [regex]::Replace($Value, '(\\*)"', '$1$1\"')
    $v = [regex]::Replace($v, '(\\+)$', '$1$1')
    return ('"' + $v + '"')
}

function Get-SwishFirstLine {
    # The first line of a text that is not empty ('' when there is none).
    param([string]$Text)
    if (-not $Text) { return '' }
    foreach ($l in ($Text -split "\r?\n")) {
        $t = $l.Trim()
        if ($t -ne '') { return $t }
    }
    return ''
}

function Test-SwishLocalRemote {
    # True when a git remote address is on this computer (addendum D15: in test mode nothing else is contacted):
    # a folder path, file:// without a host, or a network address (https://, ssh://, git://, user@host:path)
    # whose host is localhost / 127.x.x.x / ::1. A UNC path \\host\... counts by its host.
    param([string]$Url)
    $u = ([string]$Url).Trim()
    if ($u -eq '') { return $false }
    $m = [regex]::Match($u, '^([A-Za-z][A-Za-z0-9+.\-]*)://([^/\\]*)')
    if ($m.Success -and $m.Groups[1].Value.Length -gt 1) {
        $authority = $m.Groups[2].Value
        $at = $authority.LastIndexOf('@')
        if ($at -ge 0) { $authority = $authority.Substring($at + 1) }
        $hostName = $authority
        if ($authority.StartsWith('[')) {
            $close = $authority.IndexOf(']')
            if ($close -gt 0) { $hostName = $authority.Substring(0, $close + 1) }
        } else {
            $colon = $authority.IndexOf(':')
            if ($colon -ge 0) { $hostName = $authority.Substring(0, $colon) }
        }
        if ($m.Groups[1].Value -ieq 'file' -and $hostName -eq '') { return $true }
        return (Test-SwishLoopbackHost $hostName)
    }
    if ($u.StartsWith('\\') -or $u.StartsWith('//')) {
        $rest = $u.Substring(2)
        $end = $rest.IndexOfAny([char[]]@([char]92, [char]47))
        if ($end -ge 0) { $rest = $rest.Substring(0, $end) }
        return (Test-SwishLoopbackHost $rest)
    }
    if ($u -match '^[A-Za-z]:([\\/]|\z)') { return $true }            # C:\... or C:/...
    $colonAt = $u.IndexOf(':')
    $slashAt = $u.IndexOfAny([char[]]@([char]92, [char]47))
    if ($colonAt -gt 0 -and ($slashAt -lt 0 -or $colonAt -lt $slashAt)) {
        # git's short ssh form [user@]host:path
        $hostPart = $u.Substring(0, $colonAt)
        $at = $hostPart.LastIndexOf('@')
        if ($at -ge 0) { $hostPart = $hostPart.Substring($at + 1) }
        return (Test-SwishLoopbackHost $hostPart)
    }
    return $true                                                       # a relative or absolute folder path
}

function Test-SwishSamePath {
    # True when two paths name the same folder (absolute form, case ignored). A path that is not valid is
    # compared as written. Never throws.
    param([string]$A, [string]$B)
    $left = [string]$A
    $right = [string]$B
    try { $left = ConvertTo-SwishFullPath $A } catch { }
    try { $right = ConvertTo-SwishFullPath $B } catch { }
    return [string]::Equals($left, $right, [System.StringComparison]::OrdinalIgnoreCase)
}

function Join-SwishPath {
    # Folder + a child path written with / or \ (git prints forward slashes).
    param([string]$Folder, [string]$Child)
    return [System.IO.Path]::Combine($Folder, ($Child -replace '/', '\'))
}

function ConvertFrom-SwishGitQuoted {
    # A path as git prints it: plain, or "..." with C escapes (octal escapes are the bytes of UTF-8 text).
    param([string]$Text)
    if ($null -eq $Text) { return '' }
    $t = [string]$Text
    if ($t.Length -lt 2 -or -not $t.StartsWith('"') -or -not $t.EndsWith('"')) { return $t }
    $inner = $t.Substring(1, $t.Length - 2)
    $bytes = New-Object System.Collections.Generic.List[byte]
    $i = 0
    while ($i -lt $inner.Length) {
        $c = [int]$inner[$i]
        if ($c -ne 92) {
            if ($c -lt 128) { $bytes.Add([byte]$c) }
            else { foreach ($b in [System.Text.Encoding]::UTF8.GetBytes([string]$inner[$i])) { $bytes.Add($b) } }
            $i++
            continue
        }
        $i++
        if ($i -ge $inner.Length) { $bytes.Add([byte]92); break }
        $e = [int]$inner[$i]
        if ($e -ge 48 -and $e -le 55) {
            $n = 0
            $k = 0
            while ($k -lt 3 -and $i -lt $inner.Length) {
                $d = [int]$inner[$i]
                if ($d -lt 48 -or $d -gt 55) { break }
                $n = ($n * 8) + ($d - 48)
                $i++
                $k++
            }
            $bytes.Add([byte]($n -band 255))
            continue
        }
        $v = $e
        if ($e -eq 97) { $v = 7 } elseif ($e -eq 98) { $v = 8 } elseif ($e -eq 102) { $v = 12 } elseif ($e -eq 110) { $v = 10 }
        elseif ($e -eq 114) { $v = 13 } elseif ($e -eq 116) { $v = 9 } elseif ($e -eq 118) { $v = 11 }
        if ($v -lt 256) { $bytes.Add([byte]$v) }
        $i++
    }
    return [System.Text.Encoding]::UTF8.GetString($bytes.ToArray())
}

# ---------------------------------------------------------------------------------------------------------------------
#  Git: running git
# ---------------------------------------------------------------------------------------------------------------------

function Clear-SwishGitLocks {
    # After a git command had to be stopped (time limit): delete the lock files it left behind. A stopped
    # 'git commit' leaves .git\index.lock, and with that file every later git command in the checkout fails
    # ("Another git process seems to be running") - also the 'git pull' of the app's own deploy script.
    # Only lock files written since that command started are touched. Returns the names removed.
    param([string]$GitDir, [datetime]$SinceUtc)
    $removed = @()
    if (-not $GitDir) { return $removed }
    $since = $SinceUtc.AddSeconds(-2)
    $found = @()
    try {
        if (Test-Path -LiteralPath $GitDir -PathType Container) {
            $found += @(Get-ChildItem -LiteralPath $GitDir -Filter '*.lock' -Force -ErrorAction SilentlyContinue | Where-Object { -not $_.PSIsContainer })
            $refs = [System.IO.Path]::Combine($GitDir, 'refs')
            if (Test-Path -LiteralPath $refs -PathType Container) {
                $found += @(Get-ChildItem -LiteralPath $refs -Filter '*.lock' -Recurse -Force -ErrorAction SilentlyContinue | Where-Object { -not $_.PSIsContainer })
            }
        }
    } catch { }
    foreach ($f in $found) {
        if ($null -eq $f) { continue }
        $isNew = $false
        try { $isNew = ($f.LastWriteTimeUtc -ge $since -or $f.CreationTimeUtc -ge $since) } catch { $isNew = $false }
        if (-not $isNew) { continue }
        for ($attempt = 0; $attempt -lt 5; $attempt++) {
            try {
                [System.IO.File]::Delete($f.FullName)
                if (-not [System.IO.File]::Exists($f.FullName)) { $removed += $f.Name; break }
            } catch { }
            Start-Sleep -Milliseconds 200
        }
    }
    return $removed
}

function Get-SwishGitTimeLimit {
    # The time limit of one git command in seconds: 60. Only in test mode, SWISH_TEST_GIT_TIMEOUT (a whole number
    # 1 - 60) shortens it, so the tests of a git command that never answers do not wait a minute each.
    $limit = 60
    if (Test-SwishTestMode) {
        $asked = 0
        if ([int]::TryParse([string]$env:SWISH_TEST_GIT_TIMEOUT, [ref]$asked) -and $asked -ge 1 -and $asked -le 60) { $limit = $asked }
    }
    return $limit
}

function Invoke-SwishGit {
    # Runs one git command through Invoke-SwishCapture (in the app folder, or in -Dir) and returns
    # @{ ExitCode; StdOut; StdErr; TimedOut; Failed; Limit }. A command that could not be started or that ran into
    # the time limit ($Ctx.Timeout seconds, given back as Limit) has ExitCode -1, never an answer of git (a stopped
    # process ends with whatever code it was stopped with, often 1, which 'git diff --quiet' uses for "different").
    #   -Config      extra "-c key=value" settings for this call
    #   -Network     the call talks to the remote: no prompt of any kind (SPEC 10 rule 3)
    #   -PlainPaths  leave out --literal-pathspecs ("git check-ignore" refuses it; it takes its paths literally anyway)
    #   -Dir         run in this folder instead of the app folder (the top of the checkout, for paths git printed)
    #   -Hang        what running into the time limit means for this call:
    #                  'stop'    (default) git itself hangs on this server. No further git command is tried in this
    #                            step (each one would wait a minute again) and the step ends with one WARNING:
    #                            the call throws 'git hung: ...', which Invoke-SwishGitCommit reports.
    #                  'quiet'   the same, but without the exception: the caller reports it in its own words.
    #                  'expect'  a known possibility that the caller handles (fetch, push, commit); git goes on.
    # Throws only in the 'stop' case.
    param($Ctx, [string[]]$GitArgs, [string[]]$Config = @(), [switch]$Network, [switch]$PlainPaths, [string]$Hang = 'stop', [string]$Dir = '')
    $res = @{ ExitCode = -1; StdOut = ''; StdErr = ''; TimedOut = $false; Failed = $false; Limit = [int]$Ctx['Timeout'] }
    $verb = ''
    if (@($GitArgs).Count -gt 0) { $verb = [string]$GitArgs[0] }
    if ($Ctx['Dead']) {
        $res.Failed = $true
        $res.StdErr = 'git did not answer before, so ''git ' + $verb + ''' was not tried'
        return $res
    }
    $where = [string]$Ctx['Root']
    if ($Dir -ne '') { $where = $Dir }
    $started = [DateTime]::UtcNow
    try {
        $parts = New-Object System.Collections.ArrayList
        [void]$parts.Add('--no-pager')
        # file names are names, never patterns: "src/[id].js" must not match "src/i.js"
        if (-not $PlainPaths) { [void]$parts.Add('--literal-pathspecs') }
        $cfgAll = @('core.quotePath=true', 'color.ui=false', 'gc.auto=0', 'maintenance.auto=false') + @($Config)
        if ($Network) {
            $cfgAll += @('credential.interactive=never', 'core.askPass=', 'http.lowSpeedLimit=1000', 'http.lowSpeedTime=30')
        }
        foreach ($c in $cfgAll) {
            if ($c) { [void]$parts.Add('-c'); [void]$parts.Add((ConvertTo-SwishArgument ([string]$c))) }
        }
        foreach ($a in @($GitArgs)) { [void]$parts.Add((ConvertTo-SwishArgument ([string]$a))) }
        $envAll = @{}
        foreach ($k in @($Ctx.Env.Keys)) { $envAll[$k] = $Ctx.Env[$k] }
        if ($Network) { foreach ($k in @($Ctx.NetEnv.Keys)) { $envAll[$k] = $Ctx.NetEnv[$k] } }
        $r = Invoke-SwishCapture -FilePath $Ctx['Git'] -Arguments ($parts.ToArray() -join ' ') -WorkingDirectory $where -TimeoutSec $Ctx['Timeout'] -Environment $envAll
        $res.TimedOut = [bool]$r.TimedOut
        $res.ExitCode = [int]$r.ExitCode
        $res.StdOut = [string]$r.StdOut
        $res.StdErr = [string]$r.StdErr
        if ($res.TimedOut) { $res.ExitCode = -1 }
    } catch {
        $res.Failed = $true
        $res.ExitCode = -1
        $res.TimedOut = $false
        $res.StdErr = 'git could not be run: ' + (Get-SwishErrorInfo $_).Message
    }
    if ($res.TimedOut) {
        # only commands that write take lock files; a stopped one leaves them behind
        if (@('add', 'commit', 'reset', 'fetch', 'push') -contains $verb) {
            $gone = @(Clear-SwishGitLocks -GitDir ([string]$Ctx['GitDir']) -SinceUtc $started)
            if ($gone.Count -gt 0) {
                Write-SwishLine ('   git: removed the lock file(s) the stopped git command left behind: ' + ($gone -join ', '))
            }
        }
        if ($Hang -ne 'expect') {
            $Ctx['Dead'] = $true
            if ($Hang -ne 'quiet') {
                throw ('git hung: ''git ' + $verb + ''' did not answer within ' + $Ctx['Timeout'] + ' seconds and was stopped')
            }
        }
    }
    return $res
}

function Get-SwishGitReason {
    # git's own one-line reason of a failed command, cleaned for the screen.
    param($Result, [string]$Secret = '')
    if ($Result.TimedOut) { return 'it did not finish within the time limit and was stopped' }
    $lines = @()
    foreach ($l in (([string]$Result.StdErr + "`n" + [string]$Result.StdOut) -split "\r?\n")) {
        $t = $l.Trim()
        if ($t -ne '') { $lines += $t }
    }
    # git says the specific thing first ("error: gpg failed to sign the data") and the general one last
    # ("fatal: failed to write commit object"): show both; a message of the server ("remote: error: ...") wins.
    $fatal = ''
    $err = ''
    $remoteErr = ''
    $remoteAny = ''
    foreach ($l in $lines) {
        if ($l -match 'Could not read from remote repository') { continue }
        if ($l -match '^fatal:') { if ($fatal -eq '') { $fatal = $l } }
        elseif ($l -match '^error:') { if ($err -eq '') { $err = $l.TrimEnd(':') } }
        elseif ($l -match '^remote: *(error|fatal)') { if ($remoteErr -eq '') { $remoteErr = $l } }
        elseif ($l -match '^remote:') { if ($remoteAny -eq '') { $remoteAny = $l } }
    }
    $pick = ''
    if ($remoteErr -ne '') { $pick = $remoteErr }
    elseif ($err -ne '' -and $fatal -ne '') { $pick = $err + '; ' + $fatal }
    elseif ($fatal -ne '') { $pick = $fatal }
    elseif ($err -ne '') { $pick = $err }
    elseif ($remoteAny -ne '') { $pick = $remoteAny }
    if (-not $pick) {
        foreach ($l in $lines) { if ($l -notmatch '^(hint|warning):') { $pick = $l; break } }
    }
    if (-not $pick -and $lines.Count -gt 0) { $pick = $lines[0] }
    if (-not $pick) { $pick = 'exit code ' + $Result.ExitCode }
    return (ConvertTo-SwishSafeText -Text $pick -Secret $Secret -Max 240)
}

function Get-SwishRemoteAnswer {
    # What the answer of 'git push --porcelain' (or 'git fetch') means:
    #   Kind = ok | rejected | auth | timeout | other      Reason = git's one-line reason
    #   Seconds = the time limit, only when the call was stopped at it
    param($Result, [string]$Secret = '')
    if ($Result.TimedOut) {
        # stopped at our own time limit: Seconds says which one (Invoke-SwishGit gives it as Limit)
        $limit = 60
        if ($Result -is [System.Collections.IDictionary] -and $Result.Contains('Limit')) { $limit = [int]$Result['Limit'] }
        return @{ Kind = 'timeout'; Reason = ('no answer within ' + $limit + ' seconds'); Seconds = $limit }
    }
    $out = [string]$Result.StdOut
    $err = [string]$Result.StdErr
    $failed = $false
    if ($Result -is [System.Collections.IDictionary] -and $Result.Contains('Failed')) { $failed = [bool]$Result['Failed'] }
    $bang = ''
    foreach ($l in ($out -split "\r?\n")) {
        if ($l -match '^!\t[^\t]*\t(.*)$') { $bang = $Matches[1].Trim(); break }
    }
    if ($Result.ExitCode -eq 0 -and -not $failed -and $bang -eq '') { return @{ Kind = 'ok'; Reason = '' } }
    $all = $err + "`n" + $out
    if ($bang -match '(?i)\((fetch first|non-fast-forward)\)' -or
        $all -match '(?i)Updates were rejected because the (remote contains work|tip of your current branch is behind)') {
        $why = $bang
        if (-not $why) { $why = '[rejected]' }
        return @{ Kind = 'rejected'; Reason = (ConvertTo-SwishSafeText -Text $why -Secret $Secret -Max 200) }
    }
    if ($bang -ne '') {
        # refused by the server (a protected branch, a server-side hook): add what the server said
        $said = ''
        foreach ($l in ($err -split "\r?\n")) {
            if ($said -eq '' -and $l.Trim() -match '^remote: *(error|fatal)') { $said = ' - ' + $l.Trim() }
        }
        return @{ Kind = 'other'; Reason = (ConvertTo-SwishSafeText -Text ($bang + $said) -Secret $Secret -Max 240) }
    }
    $auth = '(?i)could not read (Username|Password)|terminal prompts disabled|unable to get password from user' +
            '|user interactivity has been disabled|Authentication failed|Permission denied \(|Host key verification failed' +
            '|returned error: 40[13]|Invalid username or (password|token)|Permission to \S+ denied|marked as read only' +
            '|Bad credentials|Missing or invalid credentials|password authentication (was removed|is not supported)' +
            '|Logon failed|HTTP Basic: Access denied'
    if ($all -match $auth) { return @{ Kind = 'auth'; Reason = (Get-SwishGitReason $Result $Secret) } }
    # git (curl, ssh) gave up waiting by itself: the same thing as our own time limit
    if ($all -match '(?i)timed out|Operation too slow|Timeout was reached') {
        return @{ Kind = 'timeout'; Reason = (Get-SwishGitReason $Result $Secret) }
    }
    return @{ Kind = 'other'; Reason = (Get-SwishGitReason $Result $Secret) }
}

function Read-SwishCommitIds {
    # The commit ids this deploy made earlier in this checkout (<git dir>\swish-sso-commits, one per line).
    param([string]$File)
    $ids = @()
    try {
        if ($File -and (Test-Path -LiteralPath $File -PathType Leaf)) {
            foreach ($l in [System.IO.File]::ReadAllLines($File)) {
                $t = ([string]$l).Trim().ToLowerInvariant()
                if ($t -match '^[0-9a-f]{40,64}$') { $ids += $t }
            }
        }
    } catch { }
    return $ids
}

function Get-SwishBlobIds {
    # The git blob ids of a file: as it is, with every CRLF turned into LF, and with every line ending as CRLF.
    # git stores a text file in one of these forms, depending on its line-ending settings.
    param([string]$File, [int]$IdLength = 40)
    $ids = @()
    $latin = [System.Text.Encoding]::GetEncoding(28591)
    $raw = [System.IO.File]::ReadAllBytes($File)
    $lfText = ($latin.GetString($raw)).Replace("`r`n", "`n")
    $variants = @($raw, $latin.GetBytes($lfText), $latin.GetBytes($lfText.Replace("`n", "`r`n")))
    $algo = $null
    try {
        if ($IdLength -eq 64) { $algo = [System.Security.Cryptography.SHA256]::Create() }
        else { $algo = [System.Security.Cryptography.SHA1]::Create() }
        foreach ($data in $variants) {
            $head = [System.Text.Encoding]::ASCII.GetBytes('blob ' + $data.Length + [char]0)
            $all = New-Object byte[] ($head.Length + $data.Length)
            [System.Array]::Copy($head, 0, $all, 0, $head.Length)
            [System.Array]::Copy($data, 0, $all, $head.Length, $data.Length)
            $hex = ([System.BitConverter]::ToString($algo.ComputeHash($all))).Replace('-', '').ToLowerInvariant()
            if ($ids -notcontains $hex) { $ids += $hex }
        }
    } finally {
        if ($null -ne $algo) { try { $algo.Clear() } catch { } }
    }
    return $ids
}

function Reset-SwishStaged {
    # 'git reset -q -- <paths>': takes the files out of the index again (in the app folder, or in -Dir for paths
    # that are relative to the top of the checkout). Returns $true when that worked.
    param($Ctx, [string[]]$Paths, [string]$Dir = '')
    if (@($Paths).Count -eq 0) { return $true }
    $r = Invoke-SwishGit -Ctx $Ctx -GitArgs (@('reset', '-q', '--') + @($Paths)) -Hang 'quiet' -Dir $Dir
    if ($r.ExitCode -ne 0) {
        Write-SwishLine ('   git: the files could not be taken out of the index again (' + (Get-SwishGitReason $r ([string]$Ctx['Secret'])) + ').')
        return $false
    }
    return $true
}

function Remove-SwishGitLeftover {
    # ADD-D4-TEMPFILE: a run killed while git checked the staged files for the secret leaves its pattern file
    # %TEMP%\swish-git-<guid>.tmp (the secret in clear) behind. Every such file older than one hour is deleted
    # (a check that is running now is never that old: git gets 60 s). Never throws.
    try {
        $folder = [System.IO.Path]::GetTempPath()
        $limit = [DateTime]::UtcNow.AddHours(-1)
        foreach ($f in [System.IO.Directory]::GetFiles($folder, 'swish-git-*.tmp')) {
            try {
                if ([System.IO.Path]::GetFileName($f) -notmatch '^swish-git-[0-9a-f]{32}\.tmp\z') { continue }
                if ([System.IO.File]::GetLastWriteTimeUtc($f) -lt $limit) { [System.IO.File]::Delete($f) }
            } catch { }
        }
    } catch { }
}

function Test-SwishStagedSecret {
    # SPEC 10 rule 8: the staged content must not contain the app's secret. git reads the secret from a
    # temporary file (never from the command line); the file is deleted in 'finally'.
    # Returns 'clean', 'found' (or 'found: <file names>') or 'failed: <why>'.
    param($Ctx, [string[]]$Paths)
    $secret = [string]$Ctx['Secret']
    if ($secret -eq '') { return 'failed: the secret of this app is not available here' }
    if ($secret -match '[\r\n]') { return 'failed: the secret of this app is not a single line' }
    $state = 'failed: the check did not run'
    $tmp = ''
    Remove-SwishGitLeftover
    try {
        $tmp = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), ('swish-git-' + [Guid]::NewGuid().ToString('N') + '.tmp'))
        [System.IO.File]::WriteAllBytes($tmp, (New-Object System.Text.UTF8Encoding($false)).GetBytes($secret))
        $g = Invoke-SwishGit -Ctx $Ctx -GitArgs (@('grep', '--cached', '-q', '-F', '-f', $tmp, '--') + @($Paths)) -Hang 'quiet'
        if ($g.TimedOut) { $state = 'failed: git did not finish the check in time' }
        elseif ($g.Failed) { $state = 'failed: git could not be run' }
        elseif ($g.ExitCode -eq 1) { $state = 'clean' }
        elseif ($g.ExitCode -eq 0) {
            $state = 'found'
            # which file(s)? Names only, for the message; when git cannot tell, the answer stays 'found'.
            $w = Invoke-SwishGit -Ctx $Ctx -GitArgs (@('grep', '--cached', '-l', '-F', '-f', $tmp, '--') + @($Paths)) -Hang 'expect'
            if ($w.ExitCode -eq 0) {
                $names = @()
                foreach ($line in (([string]$w.StdOut) -split "\r?\n")) {
                    $n = ConvertFrom-SwishGitQuoted ($line.Trim())
                    if ($n -ne '' -and $names.Count -lt 5) { $names += (ConvertTo-SwishSafeText -Text $n -Secret $secret -Max 120) }
                }
                if ($names.Count -gt 0) { $state = 'found: ' + ($names -join ', ') }
            }
        }
        else { $state = 'failed: ' + (Get-SwishGitReason $g $secret) }
    } catch {
        $state = 'failed: ' + (ConvertTo-SwishSafeText -Text (Get-SwishErrorInfo $_).Message -Secret $secret)
    } finally {
        if ($tmp) {
            for ($attempt = 0; $attempt -lt 10; $attempt++) {
                try { [System.IO.File]::Delete($tmp) } catch { }
                if (-not [System.IO.File]::Exists($tmp)) { break }
                Start-Sleep -Milliseconds 100
            }
            if ([System.IO.File]::Exists($tmp)) {
                # could not be deleted (locked by another program): at least empty it
                try { [System.IO.File]::WriteAllBytes($tmp, (New-Object byte[] 0)) } catch { }
                Write-SwishLine '   git: a temporary file of the secret check could not be deleted; it was emptied instead.'
            }
        }
    }
    return $state
}

function Get-SwishOtherChanges {
    # SPEC 10 rule 11: tracked files (whole checkout) that differ from HEAD, minus the excluded folders.
    # Returns the paths (relative to the top of the checkout); $null when git could not tell.
    param($Ctx, [string]$Prefix, [string[]]$Exclude)
    $r = Invoke-SwishGit -Ctx $Ctx -GitArgs @('status', '--porcelain', '--untracked-files=no') -Hang 'quiet'
    if ($r.ExitCode -ne 0) {
        Write-SwishLine ('   git: the other changed files could not be listed (' + (Get-SwishGitReason $r ([string]$Ctx['Secret'])) + ').')
        return $null
    }
    $skip = @()
    foreach ($x in @($Exclude)) {
        $e = (([string]$x) -replace '\\', '/').Trim().Trim('/')
        if ($e -ne '') { $skip += ($Prefix + $e + '/') }
    }
    $list = @()
    foreach ($l in ($r.StdOut -split "\r?\n")) {
        if ($l.Length -lt 4) { continue }
        $rest = $l.Substring(3)
        $arrow = $rest.IndexOf(' -> ')
        if ($arrow -ge 0 -and ($l.Substring(0, 2) -match '[RC]')) { $rest = $rest.Substring($arrow + 4) }
        $path = ConvertFrom-SwishGitQuoted ($rest.Trim())
        if ($path -eq '') { continue }
        $out = $false
        foreach ($s in $skip) {
            if (($path + '/').StartsWith($s, [System.StringComparison]::OrdinalIgnoreCase)) { $out = $true; break }
        }
        if (-not $out) { $list += $path }
    }
    return ,$list
}

function Add-SwishOtherChangesWarning {
    # SPEC 10 rule 11 as one WARNING (up to 12 names). Never throws.
    # Returns what to add to the status line ('' when nothing else differs or git could not tell).
    param($Ctx, [string]$Prefix, [string[]]$Exclude)
    try {
        $others = Get-SwishOtherChanges -Ctx $Ctx -Prefix $Prefix -Exclude $Exclude
        if ($null -eq $others) { return '' }
        $others = @($others)
        if ($others.Count -eq 0) { return '' }
        $shown = @()
        for ($i = 0; $i -lt $others.Count -and $i -lt 12; $i++) { $shown += (ConvertTo-SwishSafeText -Text ([string]$others[$i]) -Secret ([string]$Ctx['Secret']) -Max 120) }
        $more = ''
        if ($others.Count -gt 12) { $more = ' and ' + ($others.Count - 12) + ' more' }
        Add-SwishNote ('git: ' + $others.Count + ' other file(s) that git tracks differ from their committed version: ' + ($shown -join ', ') + $more +
                     '. The next ''git pull'' of the app''s own deploy script may refuse until a developer commits them or puts them back.') -Warning
        return (', other tracked files differ: ' + $others.Count)
    } catch {
        return ''
    }
}

# ---------------------------------------------------------------------------------------------------------------------
#  Git: what GitHub does not have (SPEC-ADDENDUM D13). The deploy never leaves a commit on the server that is not on
#  GitHub: the apps' own deploy scripts run 'git pull --ff-only', and such a commit breaks that pull from the day the
#  developer pushes anything. A commit that cannot be pushed is taken back again; the files stay as deployed.
# ---------------------------------------------------------------------------------------------------------------------

function Add-SwishGitOutcome {
    # The step's main NOTE or WARNING: a fetch note that is still pending is said first, and the text is kept as the
    # result's git.note. Never throws.
    # A WARNING of the step that leaves the sign-on files uncommitted or not on GitHub ($Box.Committed is not true -
    # the caller sets it before): the recipe's Git.NotPushedNote (what that means for this app, D13) follows it, also
    # in git.note - once. A warning about something else while the files ARE committed and on GitHub (for example
    # "pushed: no - other unpushed commits") gets no such note: it would not be true.
    param($Box, [string]$Text, [switch]$Warning)
    try {
        if ($Box -is [System.Collections.IDictionary]) {
            $own = [string]$Box['NotPushedNote']
            if ($Warning -and $own -ne '' -and -not [bool]$Box['Committed'] -and -not $Text.Contains($own)) { $Text = $Text.TrimEnd() + ' ' + $own }
            $p = [string]$Box['Pending']
            $Box['Pending'] = ''
            if ($p -ne '') { Add-SwishNote $p }
            $Box['Note'] = $Text
        }
    } catch { }
    Add-SwishNote $Text -Warning:$Warning
}

function Format-SwishShortIds {
    # "1a2b3c4" or "1a2b3c4 and 2 more" (the first id of the list) for the messages
    param([string[]]$Ids)
    $list = @()
    foreach ($i in @($Ids)) { if ($i -and ([string]$i).Length -ge 7) { $list += [string]$i } }
    if ($list.Count -eq 0) { return '' }
    $t = $list[0].Substring(0, 7)
    if ($list.Count -gt 1) { $t += ' and ' + ($list.Count - 1) + ' more' }
    return $t
}

function Get-SwishUnpushed {
    # The commits of the checkout that GitHub does not have (<Tracking>..HEAD), and which of them are this deploy's
    # own (listed in swish-sso-commits). Returns
    #   @{ Ok; Why; Head; Ahead; Top; Base; Foreign; OwnBelow }
    #     Top      this deploy's commits at the top of the branch, HEAD first, each with exactly one parent
    #     Base     the commit right below Top ('' when Top is empty): what HEAD is after taking Top back
    #     Foreign  commits GitHub does not have that this deploy did not make
    #     OwnBelow this deploy's commits that lie under a foreign one (they can be neither pushed nor taken back alone)
    param($Ctx, [string]$Tracking, [string[]]$Known, [string]$Hang = 'stop')
    $res = @{ Ok = $false; Why = ''; Head = ''; Ahead = @(); Top = @(); Base = ''; Foreign = @(); OwnBelow = @() }
    $secret = [string]$Ctx['Secret']
    $h = Invoke-SwishGit -Ctx $Ctx -GitArgs @('rev-parse', '-q', '--verify', 'HEAD^{commit}') -Hang $Hang
    $head = (Get-SwishFirstLine $h.StdOut).ToLowerInvariant()
    if ($h.ExitCode -ne 0 -or $head -notmatch '^[0-9a-f]{40,64}$') { $res.Why = Get-SwishGitReason $h $secret; return $res }
    $r = Invoke-SwishGit -Ctx $Ctx -GitArgs @('rev-list', '--parents', ($Tracking + '..HEAD')) -Hang $Hang
    if ($r.ExitCode -ne 0) { $res.Why = Get-SwishGitReason $r $secret; return $res }
    $parents = @{}
    $order = @()
    foreach ($l in (([string]$r.StdOut) -split "\r?\n")) {
        $ids = @()
        foreach ($w in ($l.Trim().ToLowerInvariant() -split ' +')) { if ($w -match '^[0-9a-f]{40,64}$') { $ids += $w } }
        if ($ids.Count -eq 0) { continue }
        $up = @()
        for ($i = 1; $i -lt $ids.Count; $i++) { $up += $ids[$i] }
        $parents[$ids[0]] = $up
        $order += $ids[0]
    }
    $mine = @{}
    foreach ($k in @($Known)) { if ($k) { $mine[([string]$k).Trim().ToLowerInvariant()] = $true } }
    $top = @()
    $cur = $head
    while ($parents.ContainsKey($cur) -and $mine.ContainsKey($cur) -and @($parents[$cur]).Count -eq 1) {
        $top += $cur
        $cur = [string](@($parents[$cur])[0])
    }
    $foreign = @()
    $below = @()
    foreach ($id in $order) {
        if (-not $mine.ContainsKey($id)) { $foreign += $id }
        elseif ($top -notcontains $id) { $below += $id }
    }
    $res.Head = $head
    $res.Ahead = $order
    $res.Top = $top
    if ($top.Count -gt 0) { $res.Base = $cur }
    $res.Foreign = $foreign
    $res.OwnBelow = $below
    $res.Ok = $true
    return $res
}

function Get-SwishCommitFiles {
    # The files that the commits <Base>..<Head> changed, as paths from the top of the checkout (run it there: -Dir).
    # $null when git cannot tell.
    param($Ctx, [string]$Base, [string]$Head, [string]$Dir)
    if ($Base -eq '' -or $Head -eq '') { return $null }
    $r = Invoke-SwishGit -Ctx $Ctx -GitArgs @('diff', '--name-only', '--no-renames', '--no-ext-diff', $Base, $Head) -Hang 'quiet' -Dir $Dir
    if ($r.ExitCode -ne 0) { return $null }
    $list = @()
    foreach ($l in (([string]$r.StdOut) -split "\r?\n")) {
        if ($l -eq '') { continue }
        $list += (ConvertFrom-SwishGitQuoted $l)
    }
    return ,$list
}

function Remove-SwishCommitIds {
    # Takes commit ids out of <git dir>\swish-sso-commits (they were taken back). Never throws.
    param([string]$File, [string[]]$Ids)
    try {
        if (-not $File -or -not (Test-Path -LiteralPath $File -PathType Leaf)) { return }
        $drop = @{}
        foreach ($i in @($Ids)) { if ($i) { $drop[([string]$i).Trim().ToLowerInvariant()] = $true } }
        $keep = New-Object System.Collections.Generic.List[string]
        foreach ($l in [System.IO.File]::ReadAllLines($File)) {
            $t = ([string]$l).Trim().ToLowerInvariant()
            if ($t -eq '' -or $drop.ContainsKey($t)) { continue }
            $keep.Add($t)
        }
        if ($keep.Count -eq 0) { [System.IO.File]::Delete($File) }
        else { [System.IO.File]::WriteAllText($File, (($keep.ToArray() -join "`r`n") + "`r`n"), (New-Object System.Text.ASCIIEncoding)) }
    } catch {
        Write-SwishLine '   git: .git\swish-sso-commits could not be updated (the id of a commit that was taken back stays listed there; that does no harm).'
    }
}

function Test-SwishGitChanges {
    # Does any of these files differ from the last commit (new files included)? A look only: nothing is staged.
    # $true also when git cannot tell.
    param($Ctx, [string[]]$Paths)
    if (@($Paths).Count -eq 0) { return $false }
    $st = Invoke-SwishGit -Ctx $Ctx -GitArgs (@('status', '--porcelain', '--untracked-files=all', '--') + @($Paths))
    if ($st.ExitCode -eq 0 -and ([string]$st.StdOut).Trim() -eq '') { return $false }
    return $true
}

function Test-SwishSameAsRemote {
    # Are these files in the last commit exactly what GitHub has (<Tracking>)? A look only; $false when unknown.
    param($Ctx, [string]$Tracking, [string[]]$Paths)
    if (@($Paths).Count -eq 0) { return $false }
    $d = Invoke-SwishGit -Ctx $Ctx -GitArgs (@('diff', '--quiet', '--no-ext-diff', $Tracking, 'HEAD', '--') + @($Paths)) -Hang 'quiet'
    return ($d.ExitCode -eq 0)
}

function Test-SwishOnRemote {
    # D13: a push did not succeed - does GitHub have the commit after all? A fresh fetch as in rule 4, then
    # 'git merge-base --is-ancestor <commit> <tracking>'. Returns 'yes', 'no' or 'unknown: <why>'.
    param($Ctx, [string]$Commit, [string[]]$FetchArgs, [string]$Tracking)
    $secret = [string]$Ctx['Secret']
    $f = Invoke-SwishGit -Ctx $Ctx -GitArgs $FetchArgs -Network -Hang 'expect'
    if ($f.ExitCode -ne 0 -or $f.TimedOut -or $f.Failed) {
        $fc = Get-SwishRemoteAnswer $f $secret
        $why = [string]$fc.Reason
        if ($fc.Kind -eq 'auth') { $why = 'no GitHub sign-in' }
        return ('unknown: ' + $why)
    }
    $m = Invoke-SwishGit -Ctx $Ctx -GitArgs @('merge-base', '--is-ancestor', $Commit, $Tracking) -Hang 'quiet'
    if ($m.ExitCode -eq 0) { return 'yes' }
    if ($m.ExitCode -eq 1) { return 'no' }
    return ('unknown: ' + (Get-SwishGitReason $m $secret))
}

function Get-SwishPushReason {
    # A failed push in words: @{ Why = the one-line reason of the warning; Short = for the status line }
    param($Class, [bool]$Fetched)
    $kind = [string]$Class.Kind
    $reason = [string]$Class.Reason
    if ($kind -eq 'auth') { return @{ Why = 'this server has no GitHub sign-in'; Short = 'no GitHub sign-in' } }
    if ($kind -eq 'rejected') {
        $w = 'GitHub has newer commits'
        if ($Fetched) { $w += ' that arrived while this deploy ran' }
        return @{ Why = $w; Short = 'GitHub has newer commits' }
    }
    if ($kind -eq 'timeout') {
        $w = 'GitHub did not answer the push (' + $reason + ')'
        if ($Class.Contains('Seconds')) { $w = 'GitHub did not answer the push within ' + $Class['Seconds'] + ' seconds' }
        return @{ Why = $w; Short = 'no answer from GitHub' }
    }
    return @{ Why = ('git push failed: ' + $reason); Short = 'git push failed' }
}

function Undo-SwishCommits {
    # D13: takes back this deploy's commits <Base>..HEAD that did not reach GitHub - only while HEAD is still exactly
    # <Expect>; otherwise nothing is changed. 'git reset -q --soft <Base>', then 'git reset -q -- <the files of those
    # commits>' (the files stay in the working folder exactly as they are, nothing of them is staged), then the ids
    # leave swish-sso-commits. -Files: those files when the caller knows them already (paths from the top of the
    # checkout; -Dir is that folder). Returns @{ Ok; Moved (HEAD is not <Expect>); Head; Unstaged; Why }. Never throws.
    param($Ctx, [string]$Expect, [string]$Base, [string[]]$Ids, [string]$IdFile, [string]$Dir, $Files = $null)
    $res = @{ Ok = $false; Moved = $false; Head = ''; Unstaged = $false; Why = '' }
    try {
        $secret = [string]$Ctx['Secret']
        if ($Ctx['Dead']) { $res.Why = 'git does not answer any more'; return $res }
        $want = ([string]$Expect).ToLowerInvariant()
        if ($Base -notmatch '^[0-9a-f]{40,64}$' -or $want -notmatch '^[0-9a-f]{40,64}$') { $res.Why = 'git could not tell which commits to take back'; return $res }
        $h = Invoke-SwishGit -Ctx $Ctx -GitArgs @('rev-parse', '-q', '--verify', 'HEAD^{commit}') -Hang 'quiet' -Dir $Dir
        $head = (Get-SwishFirstLine $h.StdOut).ToLowerInvariant()
        if ($h.ExitCode -ne 0 -or $head -notmatch '^[0-9a-f]{40,64}$') { $res.Why = 'git could not name the last commit: ' + (Get-SwishGitReason $h $secret); return $res }
        $res.Head = $head
        if ($head -ne $want) { $res.Moved = $true; $res.Why = 'HEAD moved'; return $res }
        if ($null -eq $Files) { $Files = Get-SwishCommitFiles -Ctx $Ctx -Base $Base -Head $head -Dir $Dir }
        if ($null -eq $Files) { $res.Why = 'git could not list the files of the commit(s)'; return $res }
        $list = @($Files)
        $r = Invoke-SwishGit -Ctx $Ctx -GitArgs @('reset', '-q', '--soft', $Base) -Hang 'quiet' -Dir $Dir
        if ($r.ExitCode -ne 0) { $res.Why = Get-SwishGitReason $r $secret; return $res }
        $res.Ok = $true
        Write-SwishLine ('   git: took back ' + (Format-SwishShortIds @($Ids)) + ' (git reset --soft ' + $Base.Substring(0, 7) + '); the files stay as they are.')
        Remove-SwishCommitIds -File $IdFile -Ids $Ids
        $res.Unstaged = Reset-SwishStaged -Ctx $Ctx -Paths $list -Dir $Dir
    } catch {
        $res.Why = ConvertTo-SwishSafeText -Text (Get-SwishErrorInfo $_).Message -Secret ([string]$Ctx['Secret'])
    }
    return $res
}

function Add-SwishNotOnGitHubWarning {
    # D13: the ONE warning when the sign-on files are installed but not on GitHub (nothing was committed, or what was
    # committed was taken back again). A pending fetch note is dropped: the reason says it. Returns the status line.
    param($Box, [string]$Why, [string]$Short, [string]$Code, [string]$Extra = '')
    $w = ([string]$Why).Trim().TrimEnd('.')
    $text = 'git: The sign-on files are installed and working, but they are NOT on GitHub (' + $w + '). Nothing was committed. ' +
            'Until the developer has put these files on GitHub, the app''s own deploy script may refuse to run because it sees changed files. ' +
            'Give the files listed in README-SSO.txt to the developer. After the app is next deployed from GitHub, run DEPLOY-ALL.bat ' + $Code +
            ' again - it puts the sign-on files back if that deploy removed them.'
    $own = [string]$Box['NotPushedNote']
    if ($own -ne '') { $text += ' ' + $own }
    if ($Extra -ne '') { $text += ' ' + $Extra }
    $Box['Pending'] = ''
    $Box['Committed'] = $false
    $Box['Pushed'] = $false
    $Box['Commit'] = ''
    Add-SwishGitOutcome $Box $text -Warning
    $Box['Stage'] = 'reported'
    return ('nothing committed - not on GitHub (' + $Short + ')')
}

function Undo-SwishSignOnCommit {
    # D13, rule 10: the sign-on commit(s) cannot reach GitHub - take them back (Undo-SwishCommits) and say so in ONE warning.
    # Returns the status line.
    param($Box, $Ctx, [string]$Why, [string]$Short, [string]$Expect, [string]$Base, [string[]]$Ids, [string]$IdFile,
          [string]$Dir, [string]$Code, [string]$Shown, [string]$Extra = '')
    $w = ([string]$Why).Trim().TrimEnd('.')
    $Box['Committed'] = $false
    $Box['Pushed'] = $false
    if ($Ctx['Dead']) {
        Add-SwishGitOutcome $Box ('git: the sign-on commit ' + $Shown + ' was made, but it is NOT on GitHub (' + $w + ') and git stopped answering, so it could ' +
                             'not be taken back either. Until it is pushed or taken back, the app''s own deploy script may fail to pull from GitHub; ' +
                             'the next deploy of this app pushes it or takes it back.') -Warning
        $Box['Stage'] = 'reported'
        return ('committed ' + $Shown + ', NOT on GitHub - git stopped answering')
    }
    $u = Undo-SwishCommits -Ctx $Ctx -Expect $Expect -Base $Base -Ids $Ids -IdFile $IdFile -Dir $Dir
    if ($u.Ok) {
        $more = $Extra
        if (-not $u.Unstaged) { $more = ($more + ' Some of the files may still be staged in git (they could not be taken out again).').Trim() }
        return (Add-SwishNotOnGitHubWarning -Box $Box -Why $w -Short $Short -Code $Code -Extra $more)
    }
    if ($u.Moved) {
        $now = ''
        if (([string]$u.Head).Length -ge 7) { $now = ' (HEAD is now ' + ([string]$u.Head).Substring(0, 7) + ')' }
        Add-SwishGitOutcome $Box ('git: the sign-on commit ' + $Shown + ' is NOT on GitHub (' + $w + ') and was NOT taken back: somebody else made a commit on top ' +
                             'of it in the meantime' + $now + ', so nothing was changed. Until a developer has pushed or removed these commits, the app''s own ' +
                             'deploy script may fail to pull from GitHub.') -Warning
        $Box['Stage'] = 'reported'
        return ('committed ' + $Shown + ', NOT on GitHub - HEAD moved, not taken back')
    }
    Add-SwishGitOutcome $Box ('git: the sign-on commit ' + $Shown + ' is NOT on GitHub (' + $w + ') and could not be taken back (' + $u.Why + '). Until a ' +
                         'developer has pushed or removed it, the app''s own deploy script may fail to pull from GitHub; the next deploy of this app tries again.') -Warning
    $Box['Stage'] = 'reported'
    return ('committed ' + $Shown + ', NOT on GitHub - could not be taken back')
}

function Set-SwishGitResult {
    # git.committed / git.pushed / git.note of the result JSON: $script:Swish.GitResult = @{ Committed; Pushed; Note;
    # Commit }. Committed only when the sign-on files are in a commit that GitHub has; Pushed when this run pushed (or
    # GitHub had the push after all); Note = the step's main NOTE or WARNING; Commit = the commit this run made ('' when
    # none is left). Never throws.
    param($Box)
    try {
        $s = $script:Swish
        if (-not ($s -is [System.Collections.IDictionary])) { return }
        $note = ConvertTo-SwishNoteText ([string]$Box['Note'])
        if ($note.StartsWith('git: ')) { $note = $note.Substring(5) }
        $s['GitResult'] = @{ Committed = [bool]$Box['Committed']; Pushed = [bool]$Box['Pushed']; Note = $note; Commit = [string]$Box['Commit'] }
    } catch { }
}

# ---------------------------------------------------------------------------------------------------------------------
#  Git: the step itself (SPEC section 10, rules 1-11, with SPEC-ADDENDUM D13)
# ---------------------------------------------------------------------------------------------------------------------

function Invoke-SwishGitStep {
    # Does the work of Invoke-SwishGitCommit and returns the one-line status. Every outcome is ONE NOTE or WARNING
    # (Add-SwishGitOutcome; a note that GitHub could not be checked may come before it, and rule 11 may add its warning).
    # $Box tells the caller how far the step came, in case it ends with an exception (Stage: '' = nothing changed,
    # 'staged', 'committed', 'reported'; Commit: the new commit id), and what the result says (Committed, Pushed, Note).
    param($Box)
    if (-not ($Box -is [System.Collections.IDictionary])) { $Box = @{} }
    $Box['Stage'] = ''
    $Box['Commit'] = ''
    $Box['Committed'] = $false
    $Box['Pushed'] = $false
    $Box['Note'] = ''
    $Box['Pending'] = ''
    $Box['NotPushedNote'] = ''
    $S = $script:Swish
    $app = $null
    if ($S -is [System.Collections.IDictionary] -and $S.Contains('App')) { $app = $S['App'] }
    $cfg = $null
    if ($app -is [System.Collections.IDictionary] -and $app.Contains('Git')) { $cfg = $app['Git'] }
    if (-not ($cfg -is [System.Collections.IDictionary])) { return 'not used for this app' }

    $code = ''
    if ($S.Contains('Code')) { $code = ([string]$S['Code']).Trim() }
    $root = ''
    if ($S.Contains('Root')) { $root = [string]$S['Root'] }

    $secret = ''
    try {
        $sv = @(Get-SwishSecret)
        if ($sv.Count -gt 0 -and $null -ne $sv[$sv.Count - 1]) { $secret = [string]$sv[$sv.Count - 1] }
    } catch { $secret = '' }
    $Box['Secret'] = $secret                # for the caller: its own messages are cleaned of it as well

    $topWanted = $root
    if ($cfg.Contains('Top') -and [string]$cfg['Top'] -ne '') { $topWanted = [string]$cfg['Top'] }
    $wantBranch = ''
    if ($cfg.Contains('Branch') -and $null -ne $cfg['Branch']) { $wantBranch = ([string]$cfg['Branch']).Trim() }
    $message = 'SWiSH World single sign-on handoff'
    if ($cfg.Contains('Message') -and ([string]$cfg['Message']).Trim() -ne '') { $message = ([string]$cfg['Message']).Trim() }
    $exclude = @()
    if ($cfg.Contains('Exclude') -and $null -ne $cfg['Exclude']) { $exclude = @($cfg['Exclude']) }
    # D13: one app-specific sentence for the "not on GitHub" warning (APL: its own redeploy.bat refuses until then)
    if ($cfg.Contains('NotPushedNote') -and $null -ne $cfg['NotPushedNote']) {
        $Box['NotPushedNote'] = ConvertTo-SwishSafeText -Text ([string]$cfg['NotPushedNote']) -Secret $secret -Max 400
    }

    # the file list of the recipe: paths relative to Root, forward slashes
    $files = @()
    $seen = @{}
    $rawFiles = @()
    if ($cfg.Contains('Files') -and $null -ne $cfg['Files']) { $rawFiles = @($cfg['Files']) }
    foreach ($f in $rawFiles) {
        $p = ''
        $blobs = @()
        if ($f -is [System.Collections.IDictionary]) {
            if ($f.Contains('Path')) { $p = [string]$f['Path'] }
            if ($f.Contains('Blobs') -and $null -ne $f['Blobs']) {
                foreach ($b in @($f['Blobs'])) {
                    $id = ([string]$b).Trim().ToLowerInvariant()
                    if ($id -ne '') { $blobs += $id }
                }
            }
        } elseif ($null -ne $f) {
            $p = [string]$f
        }
        $p = ($p -replace '\\', '/').Trim()
        while ($p.StartsWith('./')) { $p = $p.Substring(2) }
        $bad = ($p -eq '' -or $p.StartsWith('/') -or $p.EndsWith('/') -or $p.Contains(':') -or $p.Contains('//'))
        if (-not $bad) {
            foreach ($seg in $p.Split('/')) { if ($seg -eq '..' -or $seg -eq '.') { $bad = $true } }
        }
        if ($bad) {
            if ($p -ne '') { Write-SwishLine ('   git: left out, not a file path inside the app folder: ' + (ConvertTo-SwishSafeText -Text $p -Secret $secret)) }
            continue
        }
        $key = $p.ToLowerInvariant()
        if ($seen.ContainsKey($key)) { continue }
        $seen[$key] = $true
        $files += @{ Path = $p; Blobs = $blobs }
    }

    # ---- rule 1: git installed, a checkout, the expected top folder ------------------------------------------------
    $gitExe = ''
    try { $gitExe = Resolve-SwishTool -Name 'git.exe' } catch { $gitExe = '' }
    if (-not $gitExe) {
        Add-SwishGitOutcome $Box 'git: git is not installed on this server (git.exe is not in PATH) - nothing was committed. The deploy itself is not affected.' -Warning
        return 'git is not installed - nothing committed'
    }
    if (-not $root -or -not (Test-Path -LiteralPath $root -PathType Container)) {
        Add-SwishGitOutcome $Box ('git: the app folder ' + $root + ' was not found - nothing was committed.') -Warning
        return 'app folder not found - nothing committed'
    }
    $ctx = @{
        Git     = $gitExe
        Root    = $root
        Secret  = $secret
        GitDir  = ''
        Timeout = (Get-SwishGitTimeLimit)
        Dead    = $false
        Env     = @{ GIT_OPTIONAL_LOCKS = '0'; GIT_EDITOR = ':' }
        NetEnv  = @{ GIT_TERMINAL_PROMPT = '0'; GCM_INTERACTIVE = 'never'; GIT_ASKPASS = ''; SSH_ASKPASS = '' }
    }

    $r = Invoke-SwishGit -Ctx $ctx -GitArgs @('rev-parse', '--is-inside-work-tree') -Hang 'quiet'
    if ($r.TimedOut) {
        Add-SwishGitOutcome $Box ('git: git did not answer within ' + $ctx.Timeout + ' seconds in ' + $root + ' and was stopped - nothing was committed. The deploy itself is not affected.') -Warning
        return 'git did not answer - nothing committed'
    }
    if ($r.Failed) {
        Add-SwishGitOutcome $Box ('git: ' + (Get-SwishGitReason $r $secret) + ' - nothing was committed. The deploy itself is not affected.') -Warning
        return 'git could not be run - nothing committed'
    }
    if ($r.ExitCode -ne 0 -and ([string]$r.StdErr) -match '(?i)dubious ownership') {
        # git refuses a folder that belongs to another Windows account (the app's own 'git pull' has the same problem)
        $safe = $root -replace '\\', '/'
        foreach ($l in (([string]$r.StdErr) -split "\r?\n")) {
            if ($l -match 'dubious ownership in repository at ''(.+)''\s*$') { $safe = ConvertTo-SwishSafeText -Text $Matches[1] -Secret $secret -Max 260 }
        }
        Add-SwishGitOutcome $Box ('git: git refuses to work in ' + $root + ' because the folder belongs to another Windows account ("dubious ownership") - ' +
                             'nothing was committed. To allow it, run once as the account that runs the deploy: ' +
                             'git config --global --add safe.directory "' + $safe + '"') -Warning
        return 'git refuses the folder (owner) - nothing committed'
    }
    if ($r.ExitCode -ne 0 -or (Get-SwishFirstLine $r.StdOut) -ne 'true') {
        $why = ''
        if ($r.ExitCode -ne 0) { $why = ' (git says: ' + (Get-SwishGitReason $r $secret) + ')' }
        Add-SwishGitOutcome $Box ('git: ' + $root + ' is not a git checkout - nothing was committed' + $why + '.') -Warning
        return 'not a git checkout - nothing committed'
    }
    $r = Invoke-SwishGit -Ctx $ctx -GitArgs @('rev-parse', '--show-cdup')
    $cdup = Get-SwishFirstLine $r.StdOut
    if ($r.ExitCode -ne 0 -or $cdup -notmatch '^(\.\./)*$') {
        Add-SwishGitOutcome $Box ('git: git could not tell where the checkout of ' + $root + ' starts (' + (Get-SwishGitReason $r $secret) + ') - nothing was committed.') -Warning
        return 'checkout not readable - nothing committed'
    }
    $depth = ([regex]::Matches($cdup, '\.\./')).Count
    $topHere = ConvertTo-SwishFullPath $root
    for ($i = 0; $i -lt $depth; $i++) {
        $up = [System.IO.Path]::GetDirectoryName($topHere)
        if (-not $up) { break }
        $topHere = ConvertTo-SwishFullPath $up
    }
    $topOk = Test-SwishSamePath $topHere $topWanted
    if (-not $topOk) {
        # second opinion (a folder reached through a junction): git's own idea of the top folder
        $t = Invoke-SwishGit -Ctx $ctx -GitArgs @('rev-parse', '--show-toplevel')
        if ($t.ExitCode -eq 0 -and (Get-SwishFirstLine $t.StdOut) -ne '') { $topOk = Test-SwishSamePath (Get-SwishFirstLine $t.StdOut) $topWanted }
    }
    if (-not $topOk) {
        Add-SwishGitOutcome $Box ('git: the git checkout around ' + $root + ' starts in ' + $topHere + ', not in ' + (ConvertTo-SwishFullPath $topWanted) +
                             ' - nothing was committed (the deploy never commits into another repository).') -Warning
        return 'the checkout is not the expected one - nothing committed'
    }
    # the top of the checkout: git runs there for paths it printed itself (relative to the top)
    $topDir = $topHere
    # Root as git sees it from the top of the checkout: '' or 'app/'
    $prefix = ''
    if ($depth -gt 0) {
        $segs = @((ConvertTo-SwishFullPath $root).Split('\'))
        if ($segs.Count -ge $depth) {
            $tail = @()
            for ($i = $segs.Count - $depth; $i -lt $segs.Count; $i++) { $tail += $segs[$i] }
            $prefix = ($tail -join '/') + '/'
        }
    }
    $gitDir = Join-SwishPath $topHere '.git'
    if (-not (Test-Path -LiteralPath $gitDir -PathType Container)) {
        # a work tree whose git folder is somewhere else (git worktree): ask git
        $gitDir = ''
        $g = Invoke-SwishGit -Ctx $ctx -GitArgs @('rev-parse', '--git-dir')
        $gd = (Get-SwishFirstLine $g.StdOut) -replace '/', '\'
        if ($g.ExitCode -eq 0 -and $gd -ne '') {
            if (-not [System.IO.Path]::IsPathRooted($gd)) { $gd = Join-SwishPath (ConvertTo-SwishFullPath $root) $gd }
            if (Test-Path -LiteralPath $gd -PathType Container) { $gitDir = ConvertTo-SwishFullPath $gd }
        }
    }
    $ctx.GitDir = $gitDir
    $idFile = ''
    if ($gitDir) { $idFile = Join-SwishPath $gitDir 'swish-sso-commits' }

    # ---- rule 2: on a branch, the expected one, with an upstream ---------------------------------------------------
    $r = Invoke-SwishGit -Ctx $ctx -GitArgs @('symbolic-ref', '-q', 'HEAD')
    $headRef = Get-SwishFirstLine $r.StdOut
    if ($r.Failed -or ($r.ExitCode -ne 0 -and $r.ExitCode -ne 1)) {
        Add-SwishGitOutcome $Box ('git: git could not tell which branch ' + $topHere + ' is on (' + (Get-SwishGitReason $r $secret) + ') - nothing was committed.') -Warning
        return 'branch not readable - nothing committed'
    }
    if ($r.ExitCode -ne 0 -or -not $headRef.StartsWith('refs/heads/')) {
        Add-SwishGitOutcome $Box ('git: the checkout in ' + $topHere + ' is not on a branch (detached HEAD) - nothing was committed.') -Warning
        return 'not on a branch - nothing committed'
    }
    $branch = $headRef.Substring(11)
    $branchShown = ConvertTo-SwishSafeText -Text $branch -Secret $secret -Max 80
    if ($wantBranch -ne '' -and $branch -cne $wantBranch) {
        Add-SwishGitOutcome $Box ('git: the checkout in ' + $topHere + ' is on branch ''' + $branchShown + ''', not on ''' + $wantBranch + ''' - nothing was committed.') -Warning
        return 'wrong branch - nothing committed'
    }
    $remote = ''
    $merge = ''
    $tracking = ''
    $r = Invoke-SwishGit -Ctx $ctx -GitArgs @('config', '--get', ('branch.' + $branch + '.remote'))
    if ($r.ExitCode -eq 0) { $remote = Get-SwishFirstLine $r.StdOut }
    $r = Invoke-SwishGit -Ctx $ctx -GitArgs @('config', '--get', ('branch.' + $branch + '.merge'))
    if ($r.ExitCode -eq 0) { $merge = Get-SwishFirstLine $r.StdOut }
    $r = Invoke-SwishGit -Ctx $ctx -GitArgs @('rev-parse', '--symbolic-full-name', '@{u}')
    if ($r.ExitCode -eq 0) { $tracking = Get-SwishFirstLine $r.StdOut }
    $hasUpstream = ($remote -ne '' -and $remote -ne '.' -and $merge.StartsWith('refs/heads/') -and $tracking.StartsWith('refs/remotes/'))
    if ($hasUpstream) {
        $r = Invoke-SwishGit -Ctx $ctx -GitArgs @('rev-parse', '-q', '--verify', ($tracking + '^{commit}'))
        if ($r.ExitCode -ne 0) { $hasUpstream = $false }
    }
    if (-not $hasUpstream) {
        Add-SwishGitOutcome $Box ('git: branch ''' + $branchShown + ''' in ' + $topHere + ' does not follow a branch on GitHub (no upstream) - nothing was committed.') -Warning
        return 'no upstream branch - nothing committed'
    }
    $upBranch = $merge.Substring(11)
    $remoteShown = ConvertTo-SwishSafeText -Text ($remote + ' ' + $upBranch) -Secret $secret -Max 120
    if ($wantBranch -ne '' -and $upBranch -cne $wantBranch) {
        Add-SwishGitOutcome $Box ('git: branch ''' + $branchShown + ''' in ' + $topHere + ' follows ''' + $remoteShown + ''' on GitHub, not ''' + $wantBranch + ''' - nothing was committed.') -Warning
        return 'wrong upstream branch - nothing committed'
    }
    Write-SwishLine ('   git: checkout ' + $topHere + ', branch ' + $branchShown + ' (GitHub: ' + $remoteShown + ')')

    # ---- addendum D15: in test mode nothing is sent to another computer ---------------------------------------------
    if (Test-SwishTestMode) {
        $far = $false
        foreach ($ask in @(@('remote', 'get-url', '--all', $remote), @('remote', 'get-url', '--push', '--all', $remote))) {
            $u = Invoke-SwishGit -Ctx $ctx -GitArgs $ask
            if ($u.ExitCode -ne 0) { $far = $true; continue }
            foreach ($l in (([string]$u.StdOut) -split "\r?\n")) {
                if ($l.Trim() -ne '' -and -not (Test-SwishLocalRemote $l.Trim())) { $far = $true }
            }
        }
        if ($far) {
            Add-SwishGitOutcome $Box ('git: skipped in test mode - the remote (' + $remoteShown + ') is not on this computer: nothing was committed and nothing was sent.')
            return 'skipped in test mode - nothing committed'
        }
    }

    # ---- rule 3: no prompt on network calls; ssh in batch mode unless the checkout brings its own ssh command ------
    $ownSsh = $false
    if ([string][Environment]::GetEnvironmentVariable('GIT_SSH_COMMAND') -ne '') { $ownSsh = $true }
    elseif ([string][Environment]::GetEnvironmentVariable('GIT_SSH') -ne '') { $ownSsh = $true }
    else {
        $r = Invoke-SwishGit -Ctx $ctx -GitArgs @('config', '--get', 'core.sshCommand')
        if ($r.ExitCode -ne 1) { $ownSsh = $true }      # 0 = set; anything but 1 = unknown: leave ssh alone
    }
    if (-not $ownSsh) { $ctx.NetEnv['GIT_SSH_COMMAND'] = 'ssh -o BatchMode=yes' }

    # ---- rule 4: fetch -------------------------------------------------------------------------------------------
    Write-SwishLine ('   git: checking GitHub (' + $remoteShown + ') ...')
    $fetchArgs = @('fetch', '--quiet', '--no-tags', '--no-recurse-submodules', $remote, $merge)
    $f = Invoke-SwishGit -Ctx $ctx -GitArgs $fetchArgs -Network -Hang 'expect'
    $fetched = ($f.ExitCode -eq 0 -and -not $f.TimedOut -and -not $f.Failed)
    $fetchKind = 'ok'
    $silent = ''               # GitHub did not answer the fetch: why, for the "not on GitHub" warning
    if (-not $fetched) {
        $fc = Get-SwishRemoteAnswer $f $secret
        $fetchKind = [string]$fc.Kind
        if ($fetchKind -eq 'ok') { $fetchKind = 'other' }
        $why = $fc.Reason
        if ($fc.Kind -eq 'auth') { $why = 'this server has no GitHub sign-in' }
        if ($fetchKind -eq 'timeout') {
            $silent = 'GitHub did not answer (' + $why + ')'
            if ($fc.Contains('Seconds')) { $silent = 'GitHub did not answer within ' + $fc['Seconds'] + ' seconds' }
        }
        # said together with the outcome - and left out when the outcome is "not on GitHub", whose reason says it
        $Box['Pending'] = 'git: GitHub could not be checked (' + $why + ') - going on with what this server already knows.'
    }

    # ---- which of the listed files are here and not ignored (a look only: nothing is changed yet) -------------------
    $use = @()
    $unchecked = @()
    $uncheckedWhy = ''
    foreach ($file in $files) {
        $full = Join-SwishPath (ConvertTo-SwishFullPath $root) $file.Path
        if (-not (Test-Path -LiteralPath $full -PathType Leaf)) {
            Write-SwishLine ('   git: not in ' + $root + ', not committed: ' + $file.Path)
            continue
        }
        $ci = Invoke-SwishGit -Ctx $ctx -GitArgs @('check-ignore', '-q', '--', $file.Path) -PlainPaths
        if ($ci.ExitCode -eq 0) {
            Write-SwishLine ('   git: ignored by .gitignore here, not committed: ' + $file.Path)
            continue
        }
        if ($ci.ExitCode -ne 1) {
            $unchecked += $file.Path
            if ($uncheckedWhy -eq '') { $uncheckedWhy = Get-SwishGitReason $ci $secret }
            continue
        }
        $use += @{ Path = $file.Path; Blobs = $file.Blobs; Full = $full }
    }
    if ($unchecked.Count -gt 0) {
        # half a sign-on change must never be committed: stop here, before anything is staged
        Add-SwishGitOutcome $Box ('git: git could not check these files against .gitignore: ' + ($unchecked -join ', ') + ' (' + $uncheckedWhy + ') - nothing was committed.') -Warning
        return 'nothing committed - files could not be checked'
    }
    $paths = @()
    foreach ($file in $use) { $paths += $file.Path }

    # ---- rule 5: how far GitHub is ahead; D13: this deploy's earlier commits that GitHub does not have ----------------
    $r = Invoke-SwishGit -Ctx $ctx -GitArgs @('rev-list', '--count', ('HEAD..' + $tracking))
    $behindText = Get-SwishFirstLine $r.StdOut
    if ($r.ExitCode -ne 0 -or $behindText -notmatch '^\d+$') {
        Add-SwishGitOutcome $Box ('git: this checkout could not be compared with GitHub (' + (Get-SwishGitReason $r $secret) + ') - nothing was committed.') -Warning
        return 'could not compare with GitHub - nothing committed'
    }
    $behind = [int]$behindText
    $ah = Get-SwishUnpushed -Ctx $ctx -Tracking $tracking -Known @(Read-SwishCommitIds $idFile)
    if (-not $ah.Ok) {
        Add-SwishGitOutcome $Box ('git: git could not list the commits of this checkout that GitHub does not have (' + $ah.Why + ') - nothing was committed.') -Warning
        return 'could not compare with GitHub - nothing committed'
    }
    $foreign = @($ah.Foreign)
    $foreignWhy = ''
    if ($foreign.Count -gt 0) {
        $foreignWhy = 'this checkout has ' + $foreign.Count + ' other commit(s) that are not on GitHub and were not made by this deploy (for example ' +
                      $foreign[0].Substring(0, 7) + '); the deploy only pushes its own commits'
    }
    $leftAlone = ''
    if (@($ah.OwnBelow).Count -gt 0) {
        $leftAlone = 'An earlier sign-on commit of this deploy (' + (Format-SwishShortIds @($ah.OwnBelow)) + ') is not on GitHub either; it was left alone because other commits were made on top of it.'
    }
    $blocked = ''                  # why nothing of this run can reach GitHub ('' = nothing known against it)
    $blockedShort = ''
    $tookBack = ''
    if (@($ah.Top).Count -gt 0) {
        # D13: a commit of an earlier run that is still not on GitHub is pushed in rule 10 - unless that cannot work
        # (GitHub has newer commits, foreign commits are not on GitHub, GitHub does not answer): then it is taken
        # back now. One whose files this release changed again is taken back too and committed anew.
        $topShown = Format-SwishShortIds @($ah.Top)
        $why = ''
        $short = ''
        if ($behind -gt 0) { $why = 'GitHub has ' + $behind + ' newer commit(s) that this server does not have yet'; $short = 'GitHub has newer commits' }
        elseif ($foreign.Count -gt 0) { $why = $foreignWhy; $short = 'other unpushed commits' }
        elseif ($silent -ne '') { $why = $silent; $short = 'no answer from GitHub' }
        $ownFiles = $null
        $stale = $false
        if ($why -eq '') {
            $ownFiles = Get-SwishCommitFiles -Ctx $ctx -Base $ah.Base -Head $ah.Head -Dir $topDir
            if ($null -eq $ownFiles) {
                $stale = $true
            } elseif (@($ownFiles).Count -gt 0) {
                $d = Invoke-SwishGit -Ctx $ctx -GitArgs (@('diff', '--quiet', '--no-ext-diff', 'HEAD', '--') + @($ownFiles)) -Dir $topDir
                if ($d.ExitCode -ne 0) { $stale = $true }
            }
        }
        if ($why -ne '' -or $stale) {
            $u = Undo-SwishCommits -Ctx $ctx -Expect $ah.Head -Base $ah.Base -Ids @($ah.Top) -IdFile $idFile -Dir $topDir -Files $ownFiles
            if (-not $u.Ok) {
                $whyNot = [string]$u.Why
                if ($u.Moved) { $whyNot = 'HEAD moved while this deploy ran' }
                $text = 'git: the earlier sign-on commit ' + $topShown + ' of this deploy is NOT on GitHub'
                if ($why -ne '') { $text += ' (' + $why + ')' }
                $text += ' and could not be taken back (' + $whyNot + ') - nothing was committed. Until a developer has pushed or removed it, ' +
                         'the app''s own deploy script may fail to pull from GitHub; the next deploy of this app tries again.'
                Add-SwishGitOutcome $Box $text -Warning
                return ('nothing committed - earlier commit ' + $topShown.Substring(0, 7) + ' NOT on GitHub (see the warning)')
            }
            if ($why -ne '') {
                $blocked = $why
                $blockedShort = $short
                $tookBack = 'The earlier sign-on commit ' + $topShown + ' of this deploy could not reach GitHub for the same reason and was taken back (its files stay as they are).'
                if (-not $u.Unstaged) { $tookBack += ' Some of its files may still be staged in git (they could not be taken out again).' }
            } else {
                Write-SwishLine ('   git: the earlier sign-on commit ' + $topShown + ' (not on GitHub yet) was taken back: this release changed its files again, they are committed anew.')
            }
        }
    }
    if ($behind -gt 0) {
        if ($blocked -ne '') {
            return (Add-SwishNotOnGitHubWarning -Box $Box -Why $blocked -Short $blockedShort -Code $code -Extra (($tookBack + ' ' + $leftAlone).Trim()))
        }
        # commits of this checkout that are not on GitHub and that this deploy cannot take back (normally none)
        $aheadN = $foreign.Count + @($ah.OwnBelow).Count
        # is there anything to commit at all? (a look only: nothing is staged)
        $toDo = Test-SwishGitChanges -Ctx $ctx -Paths $paths
        $needDev = 'a developer has to run ''git pull --rebase'' and ''git push'' in ' + $topHere
        $untilDev = 'a developer runs ''git pull --rebase'' and ''git push'' in ' + $topHere
        if ($toDo) {
            $text = 'git: GitHub has ' + $behind + ' newer commit(s): nothing was committed. '
            if (-not $fetched) { $text = 'git: GitHub already had ' + $behind + ' newer commit(s) when this server last looked: nothing was committed. ' }
            if ([string]$Box['NotPushedNote'] -ne '') {
                # this app's own deploy script refuses while the sign-on files are not on GitHub (the recipe says so):
                # "run it first" would send the owner in a circle
                $text += 'The sign-on files are installed and working, but they are not on GitHub.'
            } else {
                $text += 'Run the app''s own deploy script first (it pulls them), then DEPLOY-ALL.bat ' + $code + ' again.'
            }
            if ($aheadN -gt 0) { $text += ' This checkout also has ' + $aheadN + ' commit(s) that are not on GitHub: before that, ' + $needDev + '.' }
            Add-SwishGitOutcome $Box $text -Warning
            return ('nothing committed - GitHub has ' + $behind + ' newer commit(s)')
        }
        # Nothing to commit: the sign-on files are exactly what git already has. The newer commits on GitHub are
        # then no reason for a warning - the app's own deploy script pulls them whenever it is run.
        $have = 'the sign-on files are already committed'
        $status = 'already committed'
        if ($paths.Count -eq 0) {
            $have = 'none of the listed sign-on files is in ' + $root + ' - nothing to commit'
            $status = 'nothing to commit'
        }
        $gitHub = 'GitHub has ' + $behind + ' newer commit(s) that this server has not pulled yet'
        if (-not $fetched) { $gitHub = 'GitHub had ' + $behind + ' newer commit(s) when this server last looked' }
        if ($aheadN -gt 0) {
            # (git.committed first: Add-SwishGitOutcome adds the app's NotPushedNote only when it is not true)
            $Box['Committed'] = (Test-SwishSameAsRemote -Ctx $ctx -Tracking $tracking -Paths $paths)
            Add-SwishGitOutcome $Box ('git: ' + $have + ', but this checkout has ' + $aheadN + ' commit(s) that are not on GitHub and ' + $gitHub +
                                 ': the app''s own deploy script cannot pull until ' + $untilDev + '.') -Warning
            $status += ', pushed: no - GitHub has newer commits'
        } else {
            Add-SwishGitOutcome $Box ('git: ' + $have + '; ' + $gitHub + ' (nothing to do for the sign-on).')
            $status += ', GitHub has ' + $behind + ' newer commit(s)'
            $Box['Committed'] = ($paths.Count -gt 0)
        }
        $Box['Stage'] = 'reported'
        return ($status + (Add-SwishOtherChangesWarning -Ctx $ctx -Prefix $prefix -Exclude $exclude))
    }

    # ---- rule 6: git must not hold a newer version of a file this release changed -------------------------------------
    $newer = @()
    $unsure = @()
    foreach ($file in $use) {
        if (@($file.Blobs).Count -eq 0) { continue }
        $h = Invoke-SwishGit -Ctx $ctx -GitArgs @('rev-parse', '-q', '--verify', ('HEAD:./' + $file.Path))
        $headBlob = (Get-SwishFirstLine $h.StdOut).ToLowerInvariant()
        if ($h.ExitCode -eq 1 -and $headBlob -eq '') { continue }                 # git does not have this file yet
        if ($h.ExitCode -ne 0 -or $headBlob -notmatch '^[0-9a-f]{40,64}$') { $unsure += $file.Path; continue }
        if (@($file.Blobs) -contains $headBlob) { continue }                    # the version this release was made from
        $own = @()
        try { $own = @(Get-SwishBlobIds -File $file.Full -IdLength $headBlob.Length) } catch { $own = @() }
        if ($own -contains $headBlob) { continue }                              # this release's own version (a second run)
        $w = Invoke-SwishGit -Ctx $ctx -GitArgs @('hash-object', '--', $file.Path)
        if ($w.ExitCode -eq 0 -and (Get-SwishFirstLine $w.StdOut).ToLowerInvariant() -eq $headBlob) { continue }
        $newer += $file.Path
    }
    if ($newer.Count -gt 0) {
        Add-SwishGitOutcome $Box ('git: git on this server holds a newer version of: ' + ($newer -join ', ') + ' - nothing was committed. ' +
                             'This release was made from an older copy of these files, so copying it replaced that newer work; ' +
                             'ask the developer to merge the sign-on change into them.') -Warning
        return ('nothing committed - git holds a newer version of ' + $newer.Count + ' file(s)')
    }
    if ($unsure.Count -gt 0) {
        Add-SwishGitOutcome $Box ('git: git could not compare these files with its own copy: ' + ($unsure -join ', ') + ' - nothing was committed.') -Warning
        return 'nothing committed - files could not be compared'
    }

    # ---- D13: nothing is committed that cannot reach GitHub ------------------------------------------------------------
    $stop = $blocked
    $stopShort = $blockedShort
    if ($stop -eq '' -and $foreign.Count -gt 0) { $stop = $foreignWhy; $stopShort = 'other unpushed commits' }
    if ($stop -eq '' -and $silent -ne '') { $stop = $silent; $stopShort = 'no answer from GitHub' }
    if ($stop -ne '') {
        if ($blocked -ne '' -or (Test-SwishGitChanges -Ctx $ctx -Paths $paths)) {
            return (Add-SwishNotOnGitHubWarning -Box $Box -Why $stop -Short $stopShort -Code $code -Extra (($tookBack + ' ' + $leftAlone).Trim()))
        }
    }

    # ---- rule 7: stage exactly the listed files -----------------------------------------------------------------------
    $stillStaged = ' Some of the files may still be staged in git (they could not be taken out again); the next deploy of this app tries again.'
    $newCommit = ''
    $headBefore = ''
    $made = @()
    $commitPart = ''
    $toCommit = $false
    if ($paths.Count -eq 0) {
        $commitPart = 'none of the listed sign-on files is in ' + $root + ' - nothing to commit'
    } else {
        $Box['Stage'] = 'staged'
        $a = Invoke-SwishGit -Ctx $ctx -Config @('core.safecrlf=false') -GitArgs (@('add', '--') + $paths) -Hang 'quiet'
        if ($a.ExitCode -ne 0) {
            $back = Reset-SwishStaged -Ctx $ctx -Paths $paths
            $tail = ''
            if ($back) { $Box['Stage'] = '' } else { $tail = $stillStaged }
            Add-SwishGitOutcome $Box ('git: the sign-on files could not be staged (' + (Get-SwishGitReason $a $secret) + ') - nothing was committed.' + $tail) -Warning
            return 'nothing committed - git add failed'
        }
        $d = Invoke-SwishGit -Ctx $ctx -GitArgs (@('diff', '--cached', '--quiet', '--no-ext-diff', '--') + $paths) -Hang 'quiet'
        if ($d.ExitCode -eq 0) {
            $Box['Stage'] = ''
            $commitPart = 'the sign-on files are already committed'
        } elseif ($d.ExitCode -eq 1) {
            $toCommit = $true
        } else {
            $back = Reset-SwishStaged -Ctx $ctx -Paths $paths
            $tail = ''
            if ($back) { $Box['Stage'] = '' } else { $tail = $stillStaged }
            Add-SwishGitOutcome $Box ('git: git could not compare the staged files with the last commit (' + (Get-SwishGitReason $d $secret) + ') - nothing was committed.' + $tail) -Warning
            return 'nothing committed - git diff failed'
        }
    }

    if ($toCommit) {
        # ---- rule 8: the secret never goes into git ---------------------------------------------------------------------
        $guard = Test-SwishStagedSecret -Ctx $ctx -Paths $paths
        if ($guard -ne 'clean') {
            $back = Reset-SwishStaged -Ctx $ctx -Paths $paths
            $tail = ''
            if ($back) { $Box['Stage'] = '' } else { $tail = $stillStaged }
            if ($guard -eq 'found' -or $guard.StartsWith('found: ')) {
                $where = ''
                if ($guard.StartsWith('found: ')) { $where = ' It is in: ' + $guard.Substring(7) + '.' }
                Add-SwishGitOutcome $Box ('git: a file to commit contains this app''s sign-on secret - nothing was committed (the secret never goes into git).' + $where + $tail) -Warning
                return 'nothing committed - the secret is in a file to commit'
            }
            Add-SwishGitOutcome $Box ('git: the files to commit could not be checked for the sign-on secret (' + $guard.Substring(8) + ') - nothing was committed.' + $tail) -Warning
            return 'nothing committed - the secret check failed'
        }

        # ---- rule 9: commit (hooks and signing stay on; 60 second limit) -------------------------------------------------
        $idCfg = @('core.safecrlf=false')
        $n = Invoke-SwishGit -Ctx $ctx -GitArgs @('config', '--get', 'user.name')
        if (-not ($n.ExitCode -eq 0 -and (Get-SwishFirstLine $n.StdOut) -ne '')) { $idCfg += 'user.name=SWiSH World deploy' }
        $e = Invoke-SwishGit -Ctx $ctx -GitArgs @('config', '--get', 'user.email')
        if (-not ($e.ExitCode -eq 0 -and (Get-SwishFirstLine $e.StdOut) -ne '')) { $idCfg += 'user.email=it@swishhh.net' }
        $hb = Invoke-SwishGit -Ctx $ctx -GitArgs @('rev-parse', '-q', '--verify', 'HEAD^{commit}') -Hang 'quiet'
        $headBefore = (Get-SwishFirstLine $hb.StdOut).ToLowerInvariant()
        if ($hb.ExitCode -ne 0 -or $headBefore -notmatch '^[0-9a-f]{40,64}$') {
            $back = Reset-SwishStaged -Ctx $ctx -Paths $paths
            $tail = ''
            if ($back) { $Box['Stage'] = '' } else { $tail = $stillStaged }
            Add-SwishGitOutcome $Box ('git: git could not name the last commit of this checkout (' + (Get-SwishGitReason $hb $secret) + ') - nothing was committed.' + $tail) -Warning
            return 'nothing committed - the last commit could not be read'
        }
        Write-SwishLine ('   git: committing ' + $paths.Count + ' file(s) ...')
        $c = Invoke-SwishGit -Ctx $ctx -Config $idCfg -GitArgs (@('commit', '-q', '-m', $message, '--') + $paths) -Hang 'expect'
        # What counts is what the checkout says afterwards, not git's exit code: a commit that was stopped by the
        # time limit while a hook ran AFTER the commit is there; one that was stopped before is not.
        $made = @()
        $ha = Invoke-SwishGit -Ctx $ctx -GitArgs @('rev-list', ($headBefore + '..HEAD')) -Hang 'quiet'
        if ($ha.ExitCode -eq 0) {
            foreach ($l in ($ha.StdOut -split "\r?\n")) {
                $t = $l.Trim().ToLowerInvariant()
                if ($t -match '^[0-9a-f]{40,64}$') { $made += $t }
            }
        }
        if ($ha.ExitCode -ne 0) {
            # git cannot tell any more: say exactly that (nothing is taken back, nothing is pushed)
            Add-SwishGitOutcome $Box ('git: ''git commit'' ran, but afterwards git could not tell whether the commit was made (' + (Get-SwishGitReason $ha $secret) +
                                 '). Nothing was pushed: if the commit was made, it is NOT on GitHub until a developer pushes or removes it.') -Warning
            return 'commit not confirmed - see the warning'
        }
        if ($made.Count -eq 0) {
            $back = Reset-SwishStaged -Ctx $ctx -Paths $paths
            $tail = ''
            if ($back) { $Box['Stage'] = '' } else { $tail = $stillStaged }
            if ($c.TimedOut) {
                Add-SwishGitOutcome $Box ('git: ''git commit'' did not finish within ' + $ctx.Timeout + ' seconds (a commit hook or commit signing on this server is waiting) - ' +
                                     'it was stopped and nothing was committed.' + $tail) -Warning
                return 'nothing committed - git commit did not finish in time'
            }
            $why = Get-SwishGitReason $c $secret
            if ($c.ExitCode -eq 0) { $why = 'git reported no error, but there is no new commit' }
            Add-SwishGitOutcome $Box ('git: ''git commit'' failed (' + $why + ') - nothing was committed.' + $tail) -Warning
            return 'nothing committed - git commit failed'
        }
        $newCommit = $made[0]                                   # the newest one: the tip of the branch
        $Box['Stage'] = 'committed'
        $Box['Commit'] = $newCommit
        if ($c.TimedOut -or $c.ExitCode -ne 0) {
            Write-SwishLine ('   git: the commit was made, but git did not end cleanly afterwards (' + (Get-SwishGitReason $c $secret) + ').')
        }
        # every commit made here (a commit hook may add its own) is this deploy's and may be pushed by it
        $noted = $false
        if ($idFile) {
            try {
                [System.IO.File]::AppendAllText($idFile, (($made -join "`r`n") + "`r`n"), (New-Object System.Text.ASCIIEncoding))
                $noted = $true
            } catch { $noted = $false }
        }
        if (-not $noted) { Write-SwishLine '   git: the new commit could not be written down in .git\swish-sso-commits.' }
        $commitPart = 'committed ' + $newCommit.Substring(0, 7) + ' (' + $paths.Count + ' file(s))'
    }

    # ---- rule 10: push - only commits this deploy made itself; what cannot reach GitHub is taken back (D13) ------------
    $known = @(Read-SwishCommitIds $idFile)
    foreach ($m in $made) { if ($known -notcontains $m) { $known += $m } }
    $pushPart = ''
    $pushWarn = $false
    $pushShort = ''
    $ah2 = Get-SwishUnpushed -Ctx $ctx -Tracking $tracking -Known $known -Hang 'quiet'
    if (-not $ah2.Ok) {
        if ($newCommit -ne '') {
            return (Undo-SwishSignOnCommit -Box $Box -Ctx $ctx -Why ('git could not list the commits that GitHub does not have: ' + $ah2.Why) -Short 'commits could not be listed' `
                                    -Expect $newCommit -Base $headBefore -Ids $made -IdFile $idFile -Dir $topDir -Code $code -Shown $newCommit.Substring(0, 7))
        }
        $pushWarn = $true
        $pushShort = 'pushed: no - git could not list the commits'
        $pushPart = 'pushed: no - git could not list the commits that are not on GitHub (' + $ah2.Why + ')'
    } elseif (@($ah2.Ahead).Count -eq 0) {
        $pushShort = 'pushed: nothing new'
        $pushPart = 'nothing to push'
        $Box['Committed'] = ($paths.Count -gt 0)
    } elseif (@($ah2.Foreign).Count -gt 0) {
        $f2 = @($ah2.Foreign)
        $fw = 'this checkout has ' + $f2.Count + ' other commit(s) that are not on GitHub and were not made by this deploy (for example ' + $f2[0].Substring(0, 7) + ')'
        if ($newCommit -ne '') {
            # there were none a moment ago: somebody committed while this deploy ran, so its commit cannot be pushed
            return (Undo-SwishSignOnCommit -Box $Box -Ctx $ctx -Why $fw -Short 'other unpushed commits' -Expect $newCommit -Base $headBefore -Ids $made `
                                    -IdFile $idFile -Dir $topDir -Code $code -Shown $newCommit.Substring(0, 7))
        }
        $pushWarn = $true
        $pushShort = 'pushed: no - other unpushed commits'
        $pushPart = 'pushed: no - ' + $fw + '. The deploy only pushes its own commits; a developer has to push or remove the others'
        if ($leftAlone -ne '') { $pushPart += '. ' + $leftAlone.TrimEnd('.') }
        $Box['Committed'] = (Test-SwishSameAsRemote -Ctx $ctx -Tracking $tracking -Paths $paths)
    } else {
        # every commit that GitHub does not have is this deploy's own: push them
        $mine = @($ah2.Top)
        Write-SwishLine ('   git: pushing ' + @($ah2.Ahead).Count + ' commit(s) to GitHub (' + $remoteShown + ') ...')
        $p = Invoke-SwishGit -Ctx $ctx -GitArgs @('push', '--porcelain', $remote, ('HEAD:' + $merge)) -Network -Hang 'expect'
        $pc = Get-SwishRemoteAnswer $p $secret
        $said = ''
        if ($pc.Kind -ne 'ok') {
            Write-SwishLine ('   git: push answer: ' + $pc.Reason)
            # D13: did it reach GitHub after all?
            $check = Test-SwishOnRemote -Ctx $ctx -Commit $ah2.Head -FetchArgs $fetchArgs -Tracking $tracking
            if ($check -ne 'yes') {
                $pw = Get-SwishPushReason -Class $pc -Fetched $fetched
                $why = [string]$pw.Why
                # (a refused sign-in or a rejected push never delivers anything; after a time-out or another failure it
                # is worth saying that GitHub could not be asked)
                if ($check.StartsWith('unknown') -and @('timeout', 'other') -contains [string]$pc.Kind) { $why += '; GitHub could not be asked afterwards whether it arrived' }
                $extra = ''
                $earlier = @($mine | Where-Object { $made -notcontains $_ })
                if ($earlier.Count -gt 0) {
                    if ($newCommit -ne '') {
                        $extra = 'The earlier sign-on commit ' + (Format-SwishShortIds $earlier) + ' of this deploy, which was not on GitHub either, was taken back as well.'
                    } else {
                        $extra = 'The earlier sign-on commit ' + (Format-SwishShortIds $earlier) + ' of this deploy could not be pushed either and was taken back (its files stay as they are).'
                    }
                }
                $expect = $ah2.Head
                $shown = Format-SwishShortIds @($ah2.Ahead)
                if ($newCommit -ne '') { $expect = $newCommit; $shown = $newCommit.Substring(0, 7) }
                return (Undo-SwishSignOnCommit -Box $Box -Ctx $ctx -Why $why -Short ([string]$pw.Short) -Expect $expect -Base $ah2.Base -Ids $mine `
                                        -IdFile $idFile -Dir $topDir -Code $code -Shown $shown -Extra $extra)
            }
            $said = [string]$pc.Reason
            Write-SwishLine '   git: GitHub has the commit all the same - it counts as pushed.'
        }
        $Box['Committed'] = $true
        $Box['Pushed'] = $true
        $pushShort = 'pushed: yes'
        $pushPart = 'pushed: yes (' + $remoteShown + ')'
        if ($said -ne '') { $pushPart = 'pushed: yes (' + $remoteShown + '; git push reported "' + $said + '", but GitHub has the commit)' }
    }
    $status = 'nothing to commit'
    if ($newCommit -ne '') { $status = 'committed ' + $newCommit.Substring(0, 7) }
    elseif ($paths.Count -gt 0) { $status = 'already committed' }
    $status = $status + ', ' + $pushShort
    Add-SwishGitOutcome $Box ('git: ' + $commitPart + '; ' + $pushPart + '.') -Warning:$pushWarn
    $Box['Stage'] = 'reported'

    # ---- rule 11: other tracked files that differ from the last commit ------------------------------------------------
    return ($status + (Add-SwishOtherChangesWarning -Ctx $ctx -Prefix $prefix -Exclude $exclude))
}

function Invoke-SwishGitCommit {
    # SPEC section 10 with SPEC-ADDENDUM D13. No parameters: reads $script:Swish.App.Git, $script:Swish.Root and
    # $script:Swish.Code. Runs only after a deploy was verified. Returns a one-line status such as
    # "committed 1a2b3c4, pushed: yes" and leaves git.committed / git.pushed / git.note for the result JSON in
    # $script:Swish.GitResult = @{ Committed; Pushed; Note; Commit } (see Set-SwishGitResult).
    # NEVER throws and never fails the deploy: every outcome is a NOTE or a WARNING.
    $status = ''
    $box = @{ Stage = ''; Commit = ''; Secret = ''; Pending = ''; Note = ''; Committed = $false; Pushed = $false; NotPushedNote = '' }
    try {
        $out = @(Invoke-SwishGitStep -Box $box)
        if ($out.Count -gt 0 -and $null -ne $out[$out.Count - 1]) { $status = [string]$out[$out.Count - 1] }
        if ($status -eq '') { $status = 'git step ended without a result' }
        if ([string]$box['Pending'] -ne '') { Add-SwishNote ([string]$box['Pending']); $box['Pending'] = '' }
    } catch {
        # Reached only when git itself stopped answering ('git hung: ...', see Invoke-SwishGit) or on an error nobody
        # expected. Say what the state of the checkout is now.
        $err = $_
        $status = 'git step stopped - see the warning'
        try {
            if ([string]$box['Pending'] -ne '') { Add-SwishNote ([string]$box['Pending']); $box['Pending'] = '' }
            $msg = ConvertTo-SwishSafeText -Text (Get-SwishErrorInfo $err).Message -Secret ([string]$box['Secret'])
            $head = 'git: the git step stopped on an unexpected error (' + $msg + ').'
            if ($msg.StartsWith('git hung: ')) { $head = 'git: ' + $msg.Substring(10) + ', so the git step was given up.' }
            $state = ' Nothing was committed.'
            if ([string]$box['Stage'] -eq 'staged') {
                $state = ' Nothing was committed; some files of this release may still be staged in git (the next deploy of this app tries again).'
            } elseif ([string]$box['Stage'] -eq 'committed' -and ([string]$box['Commit']).Length -ge 7) {
                $short = ([string]$box['Commit']).Substring(0, 7)
                $state = ' Commit ' + $short + ' was made, but it is NOT on GitHub and could not be taken back (the next deploy of this app pushes it or takes it back).'
                $status = 'committed ' + $short + ', NOT on GitHub - git step stopped (see the warning)'
            } elseif ([string]$box['Stage'] -eq 'reported') {
                $state = ''
            }
            $text = $head + $state + ' The deploy itself is not affected.'
            if ([string]$box['Stage'] -ne 'reported') {
                # the step's outcome was not said yet: this warning is it
                $box['Committed'] = $false
                $box['Pushed'] = $false
                $box['Note'] = $text
            }
            Add-SwishNote $text -Warning
        } catch { }
    }
    Set-SwishGitResult $box
    return $status
}

# ---------------------------------------------------------------------------------------------------------------------
#  The gate file <HubDir>\sso-hold.json (SPEC section 11, with the schema and the rule of SPEC-ADDENDUM D1)
#      { "version": 1, "updatedAt": "<ISO>",
#        "apps": { "NSO": { "ready": false, "since": "<ISO>", "reason": "<one sentence>" },
#                  "PMO": { "ready": true,  "since": "<ISO>", "reason": "" } } }
#  The hub (central-task-hub\server\src\ssoHold.ts) signs people in to one of its ten gated apps ONLY when
#  apps[CODE].ready is exactly true: no file, a file it cannot read or use, no entry or anything else = on hold.
#  Read-SwishHold answers with the hub's own rules (how the file is decoded and trimmed, strict JSON, how the codes
#  are compared), so the deploy reports what the hub really decides.
# ---------------------------------------------------------------------------------------------------------------------

function ConvertTo-SwishBool {
    # $true / $false from a bool, a switch or a text: $null, '', 0, false, $false, no and off (letter case ignored)
    # are $false; every other value is $true.
    param($Value)
    if ($null -eq $Value) { return $false }
    if ($Value -is [bool]) { return $Value }
    if ($Value -is [System.Management.Automation.SwitchParameter]) { return [bool]$Value.IsPresent }
    $t = ([string]$Value).Trim()
    if ($t -eq '' -or $t -eq '0' -or $t -eq 'false' -or $t -eq '$false' -or $t -eq 'no' -or $t -eq 'off') { return $false }
    return $true
}

function ConvertTo-SwishJsTrimmed {
    # String.prototype.trim of JavaScript: the hub trims the whole file and every code with it. Its blanks are not
    # the ones of .NET: U+FEFF is one, U+0085 and U+180E are not.
    param([string]$Text)
    if (-not $Text) { return '' }
    # TAB LF VT FF CR SPACE, U+00A0, U+1680, U+2000-U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF
    $blanks = -join ([char[]]@(9, 10, 11, 12, 13, 32, 0x00A0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF))
    $other = '[^' + $blanks + [char]0x2000 + '-' + [char]0x200A + ']'
    $first = [regex]::Match($Text, $other)
    if (-not $first.Success) { return '' }
    $last = [regex]::Match($Text, $other, [System.Text.RegularExpressions.RegexOptions]::RightToLeft)
    return $Text.Substring($first.Index, $last.Index - $first.Index + 1)
}

function ConvertTo-SwishHubCode {
    # An app code as the hub compares it (normalizeSsoCode: trim().toUpperCase() of JavaScript). Two small letters
    # are upper-cased by JavaScript but not by .NET: the dotless i (U+0131 -> I) and the long s (U+017F -> S).
    param([string]$Code)
    $t = ConvertTo-SwishJsTrimmed $Code
    if ($t -eq '') { return '' }
    return $t.Replace([string][char]0x0131, 'I').Replace([string][char]0x017F, 'S').ToUpperInvariant()
}

function ConvertFrom-SwishHoldBytes {
    # The text of the file as the hub decodes it: UTF-16 LE after the mark FF FE (an odd last byte is dropped, every
    # 16-bit unit is taken as it is), anything else as UTF-8 (the mark EF BB BF becomes U+FEFF, which the trimming
    # removes; bytes that are not UTF-8 become U+FFFD).
    param([byte[]]$Bytes)
    if ($null -eq $Bytes -or $Bytes.Length -eq 0) { return '' }
    if ($Bytes.Length -ge 2 -and $Bytes[0] -eq 0xFF -and $Bytes[1] -eq 0xFE) {
        $n = $Bytes.Length - 2
        $n = $n - ($n % 2)
        if ($n -le 0) { return '' }
        $chars = New-Object char[] ([int]($n / 2))
        [System.Buffer]::BlockCopy($Bytes, 2, $chars, 0, $n)
        return (-join $chars)
    }
    return [System.Text.Encoding]::UTF8.GetString($Bytes)
}

function ConvertFrom-SwishJsonEscapes {
    # The text of a JSON string (between its quotes; ConvertFrom-SwishStrictJson has checked every escape already).
    param([string]$Inner)
    $sb = New-Object System.Text.StringBuilder
    $i = 0
    $n = $Inner.Length
    while ($i -lt $n) {
        $j = $Inner.IndexOf([char]92, $i)
        if ($j -lt 0) { [void]$sb.Append($Inner, $i, $n - $i); break }
        if ($j -gt $i) { [void]$sb.Append($Inner, $i, $j - $i) }
        $e = [int]$Inner[$j + 1]
        if ($e -eq 117) {
            [void]$sb.Append([char]([System.Convert]::ToInt32($Inner.Substring($j + 2, 4), 16)))
            $i = $j + 6
            continue
        }
        if ($e -eq 98) { [void]$sb.Append([char]8) }
        elseif ($e -eq 102) { [void]$sb.Append([char]12) }
        elseif ($e -eq 110) { [void]$sb.Append([char]10) }
        elseif ($e -eq 114) { [void]$sb.Append([char]13) }
        elseif ($e -eq 116) { [void]$sb.Append([char]9) }
        else { [void]$sb.Append([char]$e) }                       # \" \\ \/
        $i = $j + 2
    }
    return $sb.ToString()
}

function ConvertFrom-SwishJsonNumber {
    # A JSON number as JavaScript reads it: a double; one too large for a double is Infinity (.NET says "overflow").
    param([string]$Token)
    $d = 0.0
    if ([double]::TryParse($Token, [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$d)) { return $d }
    if ($Token.StartsWith('-')) { return [double]::NegativeInfinity }
    return [double]::PositiveInfinity
}

function ConvertFrom-SwishStrictJson {
    # Strict JSON exactly as JSON.parse of JavaScript takes it (the hub reads the file with JSON.parse; the JSON readers
    # of .NET accept more: single quotes, comments, trailing commas), without recursion (any depth). Objects become
    # Dictionary[string,object] (a repeated key keeps its first place and its last value, as in JavaScript), arrays
    # ArrayList, numbers double, true/false bool, null $null. Returns @{ Ok; Value }. Never throws.
    param([string]$Text)
    $res = @{ Ok = $false; Value = $null }
    try {
        if ($null -eq $Text) { return $res }
        $rx = New-Object System.Text.RegularExpressions.Regex(('\G(?:[\t\n\r ]+|"[^"\\\x00-\x1F]*(?:\\(?:["\\/bfnrt]|u[0-9A-Fa-f]{4})[^"\\\x00-\x1F]*)*"' +
                                                               '|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+\-]?[0-9]+)?|true|false|null|[{}\[\]:,])'),
                                                              [System.Text.RegularExpressions.RegexOptions]::CultureInvariant)
        $stack = New-Object System.Collections.ArrayList      # the open containers: @{ C = container; A = is a list; K = key }
        # what may come next: 0 a value, 1 a value or ']', 2 a key or '}', 3 a key, 4 ':', 5 ',' or the end of the
        # open container, 6 nothing (the document is complete)
        $state = 0
        $root = $null
        $pos = 0
        $len = $Text.Length
        while ($pos -lt $len) {
            $m = $rx.Match($Text, $pos)
            if (-not $m.Success -or $m.Index -ne $pos -or $m.Length -eq 0) { return $res }
            $pos += $m.Length
            $tok = $m.Value
            $c = [int]$tok[0]
            if ($c -eq 32 -or $c -eq 10 -or $c -eq 13 -or $c -eq 9) { continue }
            if ($state -eq 6) { return $res }
            if ($state -eq 4) {
                if ($c -ne 58) { return $res }
                $state = 0
                continue
            }
            $done = $false
            $value = $null
            if ($state -eq 2 -or $state -eq 3) {
                if ($c -eq 34) {
                    $key = $tok.Substring(1, $tok.Length - 2)
                    if ($key.IndexOf([char]92) -ge 0) { $key = ConvertFrom-SwishJsonEscapes $key }
                    $stack[$stack.Count - 1]['K'] = $key
                    $state = 4
                    continue
                }
                if ($c -ne 125 -or $state -ne 2) { return $res }
                $value = $stack[$stack.Count - 1]['C']                      # {}
                $stack.RemoveAt($stack.Count - 1)
                $done = $true
            } elseif ($state -eq 5) {
                $top = $stack[$stack.Count - 1]
                if ($c -eq 44) {
                    if ($top['A']) { $state = 0 } else { $state = 3 }
                    continue
                }
                if (-not (($c -eq 93 -and $top['A']) -or ($c -eq 125 -and -not $top['A']))) { return $res }
                $value = $top['C']
                $stack.RemoveAt($stack.Count - 1)
                $done = $true
            } else {
                if ($c -eq 123) {
                    [void]$stack.Add(@{ C = (New-Object 'System.Collections.Generic.Dictionary[string,object]'); A = $false; K = '' })
                    $state = 2
                    continue
                }
                if ($c -eq 91) {
                    [void]$stack.Add(@{ C = (New-Object System.Collections.ArrayList); A = $true; K = '' })
                    $state = 1
                    continue
                }
                if ($c -eq 93) {
                    if ($state -ne 1) { return $res }
                    $value = $stack[$stack.Count - 1]['C']                  # []
                    $stack.RemoveAt($stack.Count - 1)
                } elseif ($c -eq 34) {
                    $value = $tok.Substring(1, $tok.Length - 2)
                    if ($value.IndexOf([char]92) -ge 0) { $value = ConvertFrom-SwishJsonEscapes $value }
                } elseif ($c -eq 116) { $value = $true }
                elseif ($c -eq 102) { $value = $false }
                elseif ($c -eq 110) { $value = $null }
                elseif ($c -eq 45 -or ($c -ge 48 -and $c -le 57)) { $value = ConvertFrom-SwishJsonNumber $tok }
                else { return $res }
                $done = $true
            }
            if ($done) {
                if ($stack.Count -eq 0) {
                    $root = $value
                    $state = 6
                } else {
                    $top = $stack[$stack.Count - 1]
                    if ($top['A']) { [void]$top['C'].Add($value) } else { $top['C'][[string]$top['K']] = $value }
                    $state = 5
                }
            }
        }
        if ($state -ne 6) { return $res }
        $res.Ok = $true
        $res.Value = $root
    } catch {
        $res.Ok = $false
        $res.Value = $null
    }
    return $res
}

function Get-SwishHubView {
    # What the hub makes of a parsed gate file (parseSsoHold of ssoHold.ts): $null when it cannot use the document
    # (not an object, no "apps" object); otherwise code -> @{ Ready; Reason; Since } for every entry, under the code
    # as the hub compares it. Ready only when the entry is an object whose "ready" is exactly true; a code spelled
    # twice (PMO and pmo) is ready only when every spelling says so, and the entry the hub keeps is the one reported.
    # Reason and Since are the entry's texts as written ('' when they are not text).
    param($Doc)
    $dict = [System.Collections.Generic.Dictionary[string,object]]
    if (-not ($Doc -is $dict)) { return $null }
    if (-not $Doc.ContainsKey('apps')) { return $null }
    $apps = $Doc['apps']
    if (-not ($apps -is $dict)) { return $null }
    $view = New-Object 'System.Collections.Generic.Dictionary[string,object]'
    foreach ($k in @($apps.Keys)) {
        $code = ConvertTo-SwishHubCode ([string]$k)
        if ($code -eq '') { continue }
        $raw = $apps[$k]
        $ready = $false
        $reason = ''
        $since = ''
        if ($raw -is $dict) {
            if ($raw.ContainsKey('ready') -and $raw['ready'] -is [bool]) { $ready = [bool]$raw['ready'] }
            if ($raw.ContainsKey('reason') -and $raw['reason'] -is [string]) { $reason = [string]$raw['reason'] }
            if ($raw.ContainsKey('since') -and $raw['since'] -is [string]) { $since = [string]$raw['since'] }
        }
        $seen = $null
        if ($view.ContainsKey($code)) { $seen = $view[$code] }
        if ($null -eq $seen -or ($seen['Ready'] -and -not $ready)) { $view[$code] = @{ Ready = $ready; Reason = $reason; Since = $since } }
    }
    return ,$view
}

function Test-SwishHoldShape {
    # '' when a parsed gate file has the form of SPEC-ADDENDUM D1 (more keys are allowed), else what is wrong with it.
    param($Doc)
    $dict = [System.Collections.Generic.Dictionary[string,object]]
    if (-not ($Doc -is $dict)) { return 'it is not a JSON object' }
    if (-not $Doc.ContainsKey('apps')) {
        if ($Doc.ContainsKey('hold')) { return 'it is in the old format ("hold" instead of "apps")' }
        return 'it has no "apps" list'
    }
    if (-not ($Doc['apps'] -is $dict)) { return '"apps" is not a JSON object' }
    if (-not ($Doc.ContainsKey('version') -and $Doc['version'] -is [double] -and [double]$Doc['version'] -eq 1)) { return 'it is not version 1 of the file' }
    if (-not ($Doc.ContainsKey('updatedAt') -and $Doc['updatedAt'] -is [string])) { return 'it has no "updatedAt" text' }
    foreach ($k in @($Doc['apps'].Keys)) {
        $e = $Doc['apps'][$k]
        $ok = ($e -is $dict)
        if ($ok) {
            $ok = ($e.ContainsKey('ready') -and $e['ready'] -is [bool] -and $e.ContainsKey('since') -and $e['since'] -is [string] -and
                   $e.ContainsKey('reason') -and $e['reason'] -is [string])
        }
        if (-not $ok) { return ('the entry "' + (ConvertTo-SwishSafeText -Text ([string]$k) -Max 40) + '" is not { "ready": true or false, "since": text, "reason": text }') }
    }
    return ''
}

function ConvertTo-SwishHoldJsonText {
    # Compact JSON of a value read by ConvertFrom-SwishStrictJson (Dictionary / ArrayList / double / bool / string /
    # $null), in plain ASCII, without recursion (any depth). Used to write back the keys of the gate file this
    # library does not know, unchanged in meaning.
    param($Value)
    $sb = New-Object System.Text.StringBuilder
    $work = New-Object System.Collections.Stack
    $work.Push(@{ Text = $null; Value = $Value })
    while ($work.Count -gt 0) {
        $item = $work.Pop()
        if ($null -ne $item['Text']) { [void]$sb.Append([string]$item['Text']); continue }
        $v = $item['Value']
        if ($null -eq $v) { [void]$sb.Append('null') }
        elseif ($v -is [bool]) { if ($v) { [void]$sb.Append('true') } else { [void]$sb.Append('false') } }
        elseif ($v -is [string]) { [void]$sb.Append((ConvertTo-SwishJsonString $v)) }
        elseif ($v -is [double] -or $v -is [int] -or $v -is [long] -or $v -is [decimal]) {
            [void]$sb.Append(([double]$v).ToString('R', [System.Globalization.CultureInfo]::InvariantCulture))
        }
        elseif ($v -is [System.Collections.IDictionary]) {
            $keys = @($v.Keys)
            [void]$sb.Append('{')
            $work.Push(@{ Text = '}'; Value = $null })
            for ($i = $keys.Count - 1; $i -ge 0; $i--) {
                $work.Push(@{ Text = $null; Value = $v[$keys[$i]] })
                $head = (ConvertTo-SwishJsonString ([string]$keys[$i])) + ': '
                if ($i -gt 0) { $head = ', ' + $head }
                $work.Push(@{ Text = $head; Value = $null })
            }
        }
        elseif ($v -is [System.Collections.IList]) {
            [void]$sb.Append('[')
            $work.Push(@{ Text = ']'; Value = $null })
            for ($i = $v.Count - 1; $i -ge 0; $i--) {
                $work.Push(@{ Text = $null; Value = $v[$i] })
                if ($i -gt 0) { $work.Push(@{ Text = ', '; Value = $null }) }
            }
        }
        else { [void]$sb.Append((ConvertTo-SwishJsonString ([string]$v))) }
    }
    return $sb.ToString()
}

function ConvertTo-SwishHoldBytes {
    # The exact bytes of sso-hold.json (SPEC-ADDENDUM D1) for code -> @{ ready; since; reason [; extra] }: codes
    # sorted, CRLF lines, ASCII only (so it is UTF-8 without a BOM whatever the texts are). Keys this library does
    # not know are written back as they were read: -Extra (the other top-level keys, after "apps") and the "extra"
    # of an entry (its other keys, after "reason", on the same line).
    param($Apps, [string]$UpdatedAt, $Extra = $null)
    $nl = "`r`n"
    $codes = New-Object System.Collections.Generic.List[string]
    foreach ($k in @($Apps.Keys)) { $codes.Add([string]$k) }
    $codes.Sort([System.StringComparer]::Ordinal)
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append('{' + $nl)
    [void]$sb.Append('  "version": 1,' + $nl)
    [void]$sb.Append('  "updatedAt": ' + (ConvertTo-SwishJsonString $UpdatedAt) + ',' + $nl)
    if ($codes.Count -eq 0) {
        [void]$sb.Append('  "apps": {}')
    } else {
        [void]$sb.Append('  "apps": {' + $nl)
        for ($i = 0; $i -lt $codes.Count; $i++) {
            $entry = $Apps[$codes[$i]]
            $ready = 'false'
            if ([bool]$entry['ready']) { $ready = 'true' }
            $more = ''
            $keep = $null
            if ($entry -is [System.Collections.IDictionary] -and $entry.Contains('extra')) { $keep = $entry['extra'] }
            if ($keep -is [System.Collections.IDictionary]) {
                foreach ($k in @($keep.Keys)) { $more += ', ' + (ConvertTo-SwishJsonString ([string]$k)) + ': ' + (ConvertTo-SwishHoldJsonText $keep[$k]) }
            }
            $line = '    ' + (ConvertTo-SwishJsonString $codes[$i]) + ': { "ready": ' + $ready + ', "since": ' + (ConvertTo-SwishJsonString ([string]$entry['since'])) +
                    ', "reason": ' + (ConvertTo-SwishJsonString ([string]$entry['reason'])) + $more + ' }'
            if ($i -lt $codes.Count - 1) { $line += ',' }
            [void]$sb.Append($line + $nl)
        }
        [void]$sb.Append('  }')
    }
    if ($Extra -is [System.Collections.IDictionary]) {
        foreach ($k in @($Extra.Keys)) {
            [void]$sb.Append(',' + $nl + '  ' + (ConvertTo-SwishJsonString ([string]$k)) + ': ' + (ConvertTo-SwishHoldJsonText $Extra[$k]))
        }
    }
    [void]$sb.Append($nl + '}' + $nl)
    return ,([System.Text.Encoding]::ASCII.GetBytes($sb.ToString()))
}

function Read-SwishHoldFile {
    # The bytes of sso-hold.json, read without blocking anybody (the hub may read it, a writer may replace it), with
    # 5 retries of 200 ms. A file larger than the hub reads (256 KB) is not read at all. Never throws. Returns
    #   @{ State = 'missing' | 'ok' | 'large' | 'folder' | 'unreadable'; Bytes; Size; Error }
    param([string]$File)
    $res = @{ State = 'unreadable'; Bytes = $null; Size = 0; Error = '' }
    for ($attempt = 0; $attempt -le 5; $attempt++) {
        if ($attempt -gt 0) { Start-Sleep -Milliseconds 200 }
        try {
            if ([System.IO.Directory]::Exists($File)) { $res.State = 'folder'; return $res }
            if (-not [System.IO.File]::Exists($File)) { $res.State = 'missing'; return $res }
            $fs = New-Object System.IO.FileStream($File, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read,
                                                  ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))
            try {
                $res.Size = $fs.Length
                if ($fs.Length -gt 262144) { $res.State = 'large'; return $res }
                $ms = New-Object System.IO.MemoryStream
                $fs.CopyTo($ms)
                $res.Bytes = $ms.ToArray()
                $res.State = 'ok'
                return $res
            } finally {
                $fs.Dispose()
            }
        } catch {
            $res.Error = (Get-SwishErrorInfo $_).Message
            $inner = $_.Exception.GetBaseException()
            if ($inner -is [System.IO.FileNotFoundException] -or $inner -is [System.IO.DirectoryNotFoundException]) { $res.State = 'missing'; return $res }
        }
    }
    $res.State = 'unreadable'
    return $res
}

function Import-SwishHoldFile {
    # Reads sso-hold.json. Never throws. Returns
    #   @{ Exists; Unreadable; Error; Bytes; Empty; Corrupt; Problem; View; Apps; UpdatedAt }
    #     Unreadable  it is there but could not be read at all (locked, no access, a folder): nothing is known (Error)
    #     Empty       it is there and holds nothing but blanks
    #     Corrupt     it is there but is not in the form of SPEC-ADDENDUM D1 (Problem says why): not valid JSON (by the
    #                 hub's rules), not an object, no "apps" object (also the old "hold" format), an entry of another
    #                 form, larger than 256 KB
    #     View        what the hub decides from it (Get-SwishHubView): code -> @{ Ready; Reason; Since }; empty when the
    #                 hub cannot use it at all. Also filled for a file that is Corrupt but that the hub can use.
    #     Apps        the entries of a file in the D1 form, one per code (the entry the hub uses when a code is spelled
    #                 twice): code -> @{ ready; since; reason }
    param([string]$File)
    $res = @{ Exists = $false; Unreadable = $false; Error = ''; Bytes = $null; Empty = $false; Corrupt = $false; Problem = ''
              View = $null; Apps = $null; UpdatedAt = ''; Extra = $null }
    $res.View = New-Object 'System.Collections.Generic.Dictionary[string,object]'
    $res.Apps = New-Object 'System.Collections.Generic.Dictionary[string,object]'
    try {
        $got = Read-SwishHoldFile -File $File
        if ($got.State -eq 'missing') { return $res }
        $res.Exists = $true
        if ($got.State -eq 'folder') { $res.Unreadable = $true; $res.Error = 'there is a folder of that name'; return $res }
        if ($got.State -eq 'unreadable') {
            $res.Unreadable = $true
            $res.Error = [string]$got.Error
            if ($res.Error -eq '') { $res.Error = 'unknown error' }
            return $res
        }
        if ($got.State -eq 'large') { $res.Corrupt = $true; $res.Problem = 'it is larger than 256 KB (' + $got.Size + ' bytes)'; return $res }
        $res.Bytes = $got.Bytes
        $body = ConvertTo-SwishJsTrimmed (ConvertFrom-SwishHoldBytes $got.Bytes)
        if ($body -eq '') { $res.Empty = $true; return $res }
        $p = ConvertFrom-SwishStrictJson $body
        if (-not $p.Ok) { $res.Corrupt = $true; $res.Problem = 'it is not valid JSON'; return $res }
        $doc = $p.Value
        $view = Get-SwishHubView $doc
        if ($null -ne $view) { $res.View = $view }
        $shape = Test-SwishHoldShape $doc
        if ($shape -ne '') { $res.Corrupt = $true; $res.Problem = $shape; return $res }
        $res.UpdatedAt = [string]$doc['updatedAt']
        # the keys this library does not know are kept, to be written back unchanged (top level and per entry)
        $extra = New-Object System.Collections.Specialized.OrderedDictionary
        foreach ($k in @($doc.Keys)) {
            if (@('version', 'updatedAt', 'apps') -ccontains [string]$k) { continue }
            $extra[[string]$k] = $doc[$k]
        }
        $res.Extra = $extra
        $apps = New-Object 'System.Collections.Generic.Dictionary[string,object]'
        $list = $doc['apps']
        foreach ($k in @($list.Keys)) {
            $code = ConvertTo-SwishHubCode ([string]$k)
            if ($code -eq '') { continue }
            $e = $list[$k]
            $own = New-Object System.Collections.Specialized.OrderedDictionary
            foreach ($ek in @($e.Keys)) {
                if (@('ready', 'since', 'reason') -ccontains [string]$ek) { continue }
                $own[[string]$ek] = $e[$ek]
            }
            $entry = @{ ready = [bool]$e['ready']; since = [string]$e['since']; reason = [string]$e['reason']; extra = $own }
            $keep = $true
            if ($apps.ContainsKey($code)) { $keep = ($apps[$code]['ready'] -and -not $entry['ready']) }
            if ($keep) { $apps[$code] = $entry }
        }
        $res.Apps = $apps
    } catch {
        # not expected: then nothing is known about the file
        $res.Exists = $true
        $res.Unreadable = $true
        $res.Error = (Get-SwishErrorInfo $_).Message
        $res.View = New-Object 'System.Collections.Generic.Dictionary[string,object]'
        $res.Apps = New-Object 'System.Collections.Generic.Dictionary[string,object]'
    }
    return $res
}

function Lock-SwishHoldFile {
    # One writer at a time: an exclusive handle on <file>.lock. Windows releases it even when the process
    # dies, so a lock can never be left behind; the lock file deletes itself when it is closed.
    # Returns @{ Stream; Why }: the open stream, or $null with the reason 'busy' (not free within -Seconds),
    # 'denied' (this account may not write in the folder) or 'gone' (the folder is not there).
    param([string]$Path, [int]$Seconds = 20)
    $until = [DateTime]::UtcNow.AddSeconds($Seconds)
    $wait = 30
    $denied = 0
    while ($true) {
        try {
            $fs = New-Object System.IO.FileStream($Path, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite,
                                                  [System.IO.FileShare]::None, 16, [System.IO.FileOptions]::DeleteOnClose)
            return @{ Stream = $fs; Why = '' }
        } catch {
            $inner = $_.Exception.GetBaseException()
            if ($inner -is [System.UnauthorizedAccessException]) { $denied++ } else { $denied = 0 }
            if ($inner -is [System.IO.DirectoryNotFoundException]) { return @{ Stream = $null; Why = 'gone' } }
        }
        if ($denied -ge 20) { return @{ Stream = $null; Why = 'denied' } }      # no right to write here: do not wait on
        if ([DateTime]::UtcNow -ge $until) { return @{ Stream = $null; Why = 'busy' } }
        Start-Sleep -Milliseconds $wait
        if ($wait -lt 150) { $wait += 15 }
    }
}

function Write-SwishHoldFile {
    # Writes the gate file atomically (Write-SwishFileAtomic: temporary file + replace, a read-only file stays
    # read-only) and reads it back; tried 6 times, 200 ms apart, while another program is in the way.
    # Returns '' when the file now holds exactly these bytes, else the last error text. Never throws.
    param([string]$File, [byte[]]$Bytes)
    $last = 'unknown error'
    for ($attempt = 0; $attempt -le 5; $attempt++) {
        if ($attempt -gt 0) { Start-Sleep -Milliseconds 200 }
        try {
            Write-SwishFileAtomic -Path $File -Bytes $Bytes
            if (Test-SwishBytesEqual -Left (Read-SwishBytes -Path $File) -Right $Bytes) { return '' }
            $last = 'the file read back is not what was written'
        } catch {
            $last = (Get-SwishErrorInfo $_).Message
        }
    }
    return $last
}

function Update-SwishHoldFile {
    # Read - change ONE code - write, all under the lock, so two deploys at the same moment cannot lose each other's
    # change. Returns $true when the file now says what was asked for.
    param([string]$HubDir, [string]$Code, [bool]$Hold, [string]$Reason)
    $file = [System.IO.Path]::Combine($HubDir, 'sso-hold.json')
    $got = Lock-SwishHoldFile -Path ($file + '.lock') -Seconds 20
    $lock = $got['Stream']
    if ($null -eq $lock) {
        $why = 'is being changed by another deploy and did not become free within 20 seconds'
        if ($got['Why'] -eq 'denied') {
            $why = 'cannot be changed: this Windows account may not write in ' + $HubDir
            # a leftover lock file that is read-only, or a folder of that name, is refused the same way
            $lockPath = $file + '.lock'
            try {
                if ([System.IO.Directory]::Exists($lockPath)) { $why = 'cannot be changed: there is a FOLDER named ' + $lockPath + ' (it must not be there) - delete it' }
                elseif ([System.IO.File]::Exists($lockPath) -and (([int][System.IO.File]::GetAttributes($lockPath) -band [int][System.IO.FileAttributes]::ReadOnly) -ne 0)) {
                    $why = 'cannot be changed: the lock file ' + $lockPath + ' is read-only (a leftover) - delete it'
                }
            } catch { }
        }
        elseif ($got['Why'] -eq 'gone') { $why = 'cannot be changed: the folder ' + $HubDir + ' is not there any more' }
        Add-SwishNote ('the sign-on hold list ' + $file + ' ' + $why + ' - it was not changed for ' + $Code + '.') -Warning
        return $false
    }
    try {
        $cur = Import-SwishHoldFile -File $file
        if ($cur.Unreadable) {
            Add-SwishNote ('the sign-on hold list ' + $file + ' could not be read (' + (ConvertTo-SwishSafeText -Text $cur.Error) + ') - it was not changed for ' + $Code + '.') -Warning
            return $false
        }
        $apps = $cur.Apps
        if ($cur.Corrupt) {
            # SPEC-ADDENDUM D1: a file in any other form is kept as .bad and the list starts empty. When even that copy
            # cannot be made (a read-only old .bad: then a .bad-<time> file), the file is NOT overwritten: its
            # content would be lost.
            $badName = 'sso-hold.json.bad'
            $kept = $true
            try { [System.IO.File]::Copy($file, ($file + '.bad'), $true) } catch { $kept = $false }
            if (-not $kept) {
                $badName = 'sso-hold.json.bad-' + [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss', [System.Globalization.CultureInfo]::InvariantCulture)
                $kept = $true
                try { [System.IO.File]::Copy($file, [System.IO.Path]::Combine($HubDir, $badName), $false) } catch { $kept = $false }
            }
            if (-not $kept) {
                Add-SwishNote ('the sign-on hold list ' + $file + ' could not be used (' + $cur.Problem + ') and could not be kept as sso-hold.json.bad either - it was NOT changed for ' + $Code + ' (its content would be lost). Look at that file.') -Warning
                return $false
            }
            $apps = New-Object 'System.Collections.Generic.Dictionary[string,object]'
            $tail = 'the old file is kept as ' + $badName
            Add-SwishNote ('the sign-on hold list ' + $file + ' could not be used (' + $cur.Problem + ') and was started again; ' + $tail + '. ' +
                         'Run DEPLOY-ALL.bat once so that every app is checked again.') -Warning
        }
        $ready = -not $Hold
        if ($null -eq $Reason) { $Reason = '' }
        if ($Reason.Length -gt 1000) { $Reason = $Reason.Substring(0, 997) + '...' }
        $now = [DateTime]::UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", [System.Globalization.CultureInfo]::InvariantCulture)
        $old = $null
        if ($apps.ContainsKey($Code)) { $old = $apps[$Code] }
        $since = $now
        $same = $false
        if ($null -ne $old -and [bool]$old['ready'] -eq $ready) {
            # "since" stays while "ready" does not change
            $was = [string]$old['since']
            if ($was.Trim() -ne '' -and $was.Length -le 64) { $since = $was }
            $same = ([string]::Equals($since, $was, [System.StringComparison]::Ordinal) -and
                     [string]::Equals([string]$old['reason'], $Reason, [System.StringComparison]::Ordinal))
        }
        $keepOwn = $null
        if ($null -ne $old -and $old.Contains('extra')) { $keepOwn = $old['extra'] }
        $apps[$Code] = @{ ready = $ready; since = $since; reason = $Reason; extra = $keepOwn }
        $keepTop = $null
        if (-not $cur.Corrupt) { $keepTop = $cur.Extra }
        if ($same -and $cur.Exists -and -not $cur.Corrupt -and -not $cur.Empty -and $null -ne $cur.Bytes) {
            # leave the file alone when it already is, byte for byte, what this library writes
            $unchanged = ConvertTo-SwishHoldBytes -Apps $apps -UpdatedAt $cur.UpdatedAt -Extra $keepTop
            if ([System.Convert]::ToBase64String($unchanged) -ceq [System.Convert]::ToBase64String($cur.Bytes)) { return $true }
        }
        $bytes = ConvertTo-SwishHoldBytes -Apps $apps -UpdatedAt $now -Extra $keepTop
        if ($bytes.Length -gt 262144) {
            Add-SwishNote ('the sign-on hold list ' + $file + ' would be larger than the 256 KB the hub reads - it was not changed for ' + $Code + '.') -Warning
            return $false
        }
        $problem = Write-SwishHoldFile -File $file -Bytes $bytes
        if ($problem -ne '') {
            Add-SwishNote ('the sign-on hold list ' + $file + ' could not be written (' + (ConvertTo-SwishSafeText -Text $problem) + ') - it was not changed for ' + $Code + '.') -Warning
            return $false
        }
        return $true
    } finally {
        try { $lock.Dispose() } catch { }
    }
}

function Update-SwishHold {
    # SPEC section 11 with SPEC-ADDENDUM D1:  Update-SwishHold -HubDir <dir> -Code <CODE> -Hold <bool> -Reason <text>
    # Writes apps[CODE] = { ready = (-not Hold); since = now (kept while "ready" does not change); reason } and
    # updatedAt in <HubDir>\sso-hold.json and leaves every other code alone. The hub signs people in to the app only
    # while its entry says ready. Returns $true when the file now says what was asked for, else $false.
    # Never throws and never fails a deploy. -HubDir / -Code default to the running deploy's.
    param([string]$HubDir = '', [string]$Code = '', $Hold = $true, [string]$Reason = '')
    try {
        $state = $script:Swish
        if ($state -is [System.Collections.IDictionary]) {
            if ($HubDir -eq '' -and $state.Contains('HubDir')) { $HubDir = [string]$state['HubDir'] }
            if ($Code -eq '' -and $state.Contains('Code')) { $Code = [string]$state['Code'] }
        }
        $Code = ConvertTo-SwishHubCode $Code
        if ($null -eq $Reason) { $Reason = '' }
        $want = ConvertTo-SwishBool $Hold
        if ($Code -eq '') {
            Add-SwishNote 'the sign-on hold list was not changed: no app code was given.' -Warning
            return $false
        }
        if ($HubDir -eq '' -or -not (Test-Path -LiteralPath $HubDir -PathType Container)) {
            Add-SwishNote ('the SWiSH World folder ' + $HubDir + ' was not found on this server - the sign-on hold list was not changed for ' + $Code + '.')
            return $false
        }
        $out = @(Update-SwishHoldFile -HubDir $HubDir -Code $Code -Hold $want -Reason $Reason)
        if ($out.Count -gt 0 -and $out[$out.Count - 1] -is [bool]) { return [bool]$out[$out.Count - 1] }
        return $false
    } catch {
        $msg = 'unexpected error'
        try { $msg = ConvertTo-SwishSafeText -Text (Get-SwishErrorInfo $_).Message } catch { $msg = 'unexpected error' }
        Add-SwishNote ('the sign-on hold list could not be updated (' + $msg + ').') -Warning
        return $false
    }
}

function Read-SwishHold {
    # SPEC section 11 with SPEC-ADDENDUM D1:  Read-SwishHold -HubDir <dir>  ->  hashtable  CODE -> @{ Ready; Reason; Since }
    # What the hub decides from <HubDir>\sso-hold.json, by the hub's own rules: Ready is $true only when the entry
    # of the code says "ready": true (every spelling of the code, when it is there twice); Reason and Since are the
    # entry's texts as written. No file, or a file the hub cannot read or use (empty, not valid JSON, no "apps"
    # object, larger than 256 KB) = an empty table: every code on hold. Never throws, changes nothing.
    param([string]$HubDir = '')
    # letter case is ignored when looking a code up, but ordinally: a culture-aware comparison (the default of @{})
    # could take the Kelvin sign for a K, and the hub does not
    $map = New-Object System.Collections.Hashtable ([System.StringComparer]::OrdinalIgnoreCase)
    try {
        $state = $script:Swish
        if ($HubDir -eq '' -and $state -is [System.Collections.IDictionary] -and $state.Contains('HubDir')) { $HubDir = [string]$state['HubDir'] }
        if ($HubDir -ne '') {
            $cur = Import-SwishHoldFile -File ([System.IO.Path]::Combine($HubDir, 'sso-hold.json'))
            $view = $cur.View
            foreach ($k in @($view.Keys)) {
                $v = $view[$k]
                $map[[string]$k] = @{ Ready = [bool]$v['Ready']; Reason = [string]$v['Reason']; Since = [string]$v['Since'] }
            }
        }
    } catch { }
    return $map
}

# =====================================================================================================================
#  SECTION: THE HUB .ENV MERGE (SPEC section 12, SPEC-ADDENDUM D4)
#      Get-SwishMergedEnvValue    the merge decision for ONE key - the one table (Get-SwishSecret step 2 uses it)
#      Merge-SwishEnvFile         the merged file: asks Get-SwishMergedEnvValue for every key
#  Byte-exact as the settings writer (spec 6.3). Values are never shown: key NAMES only.
# =====================================================================================================================

function Read-SwishEnvForMerge {
    # One settings file read for the merge: @{ Path; Exists; Kind; Eol; Bytes; Lines; Values; LastLine; Order;
    # Usable; Problem }.
    #   Lines     every line: @{ Text; End; Kind; Key } (Kind as Split-SwishEnvLine says: blank / comment / kv / other)
    #   Values    key -> its value as real text (the LAST active line wins), compared after trim / unquote
    #   LastLine  key -> the index in Lines of its last active line;  Order: the keys as they first appear
    #   Usable    $false when a line is not blank, a comment or KEY=value, or the file cannot be decoded; Problem
    #             then names the line NUMBER (never its text: it may hold a secret)
    # A file that does not exist: Exists = $false, no lines, Usable. A file that cannot be read throws.
    param([string]$Path)
    $file = @{ Path = $Path; Exists = $false; Kind = 'bytes'; Eol = "`r`n"; Bytes = (New-Object byte[] 0); Lines = @()
               Values = (New-Object System.Collections.Hashtable ([System.StringComparer]::Ordinal))
               LastLine = (New-Object System.Collections.Hashtable ([System.StringComparer]::Ordinal))
               Order = @(); Usable = $true; Problem = '' }
    if ([string]::IsNullOrEmpty($Path) -or -not [System.IO.File]::Exists($Path)) { return $file }
    $file.Exists = $true
    $read = $null
    try { $read = Read-SwishTextFile -Path $Path }
    catch {
        $info = Get-SwishErrorInfo $_
        if (-not $info.Clean) { throw }
        $file.Usable = $false
        $file.Problem = $info.Message
        return $file
    }
    $file.Kind = [string]$read.Kind
    $file.Eol = [string]$read.Eol
    $file.Bytes = $read.Bytes
    $lines = New-Object System.Collections.ArrayList
    $order = New-Object System.Collections.ArrayList
    foreach ($line in @(Split-SwishTextLines -Text $read.Text)) {
        $parts = Split-SwishEnvLine -Line $line.Text
        $index = $lines.Add(@{ Text = [string]$line.Text; End = [string]$line.End; Kind = [string]$parts.Kind; Key = [string]$parts.Key })
        if ($parts.Kind -eq 'other' -and $file.Usable) {
            $file.Usable = $false
            $file.Problem = 'line ' + ($index + 1) + ' is not blank, a comment or KEY=value'
        }
        if ($parts.Kind -eq 'kv') {
            if (-not $file.Values.ContainsKey($parts.Key)) { [void]$order.Add([string]$parts.Key) }
            $file.Values[$parts.Key] = ConvertFrom-SwishRawText -Text $parts.Value -Kind $file.Kind
            $file.LastLine[$parts.Key] = $index
        }
    }
    $file.Lines = $lines.ToArray()
    $file.Order = $order.ToArray()
    return $file
}

function Read-SwishEnvMergeFiles {
    # The three files of the merge, each read once: @{ Server; Release; Base (Read-SwishEnvForMerge); Merge (bool:
    # the server and the release file are both usable - otherwise the release file is used unchanged); UseBase
    # (bool: the base file exists and is usable) }. The release file must exist (a clean failure otherwise).
    param([string]$Server = '', [string]$Release = '', [string]$Base = '')
    if ([string]::IsNullOrEmpty($Release) -or -not [System.IO.File]::Exists($Release)) {
        throw (New-SwishFailure -Message ('the release settings file ' + $Release + ' was not found'))
    }
    $files = @{ Server = (Read-SwishEnvForMerge -Path $Server); Release = (Read-SwishEnvForMerge -Path $Release); Base = (Read-SwishEnvForMerge -Path $Base) }
    $files.Merge = ($files.Server.Usable -and $files.Release.Usable)
    $files.UseBase = ($files.Base.Exists -and $files.Base.Usable)
    return $files
}

function Get-SwishMergedEnvValue {
    # SPEC section 12 for ONE key - the one table (addendum D4): Merge-SwishEnvFile asks it for every key and
    # Get-SwishSecret step 2 for SSO_SECRET_<CODE>, so the apps get exactly the value the hub will have.
    # S = server value, R = release value, B = base value (the release .env of the previous deploy); each is the
    # LAST active line of the key, compared after trim / unquote; the first rule that fits decides:
    #     S missing                          -> R
    #     S == R                             -> R
    #     R empty and S not empty            -> S
    #     base present: S != B and R == B    -> S
    #     base present: S == B and R != B    -> R
    #     otherwise (both changed / no base) -> R, and the key is listed (Listed)
    #     key only on the server             -> S (kept at the end of the merged file)
    # A line that is not blank / comment / KEY=value in the server or the release file: no merge - the release file
    # is used unchanged (R; a key only the server has is then not in the result).
    #   -Server <path> -Release <path> [-Base <path>] -Key <name>   the files (server / base may be missing)
    #   -Files     the three files already read by Read-SwishEnvMergeFiles (instead of the paths)
    #   -Detail    return @{ Value; From = 'release' | 'server' | 'none'; Listed } instead of the value
    # Returns the value the key has in the merged file, read as the hub reads it, or $null when it has none.
    # Never prints a value.
    param([string]$Server = '', [string]$Release = '', [string]$Base = '', [string]$Key = '', $Files = $null, [switch]$Detail)
    if ($null -eq $Files) { $Files = Read-SwishEnvMergeFiles -Server $Server -Release $Release -Base $Base }
    $r = $null
    $s = $null
    $b = $null
    if ($Files.Release.Values.ContainsKey($Key)) { $r = [string]$Files.Release.Values[$Key] }
    if ($Files.Server.Values.ContainsKey($Key)) { $s = [string]$Files.Server.Values[$Key] }
    if ($Files.UseBase -and $Files.Base.Values.ContainsKey($Key)) { $b = [string]$Files.Base.Values[$Key] }
    $from = 'release'
    $listed = $false
    if (-not $Files.Merge) { if ($null -eq $r) { $from = 'none' } }
    elseif ($null -eq $r) { if ($null -eq $s) { $from = 'none' } else { $from = 'server' } }
    elseif ($null -eq $s) { $from = 'release' }
    elseif ([string]::Equals($s, $r, [System.StringComparison]::Ordinal)) { $from = 'release' }
    elseif ($r.Length -eq 0 -and $s.Length -gt 0) { $from = 'server' }
    elseif ($null -ne $b -and -not [string]::Equals($s, $b, [System.StringComparison]::Ordinal) -and [string]::Equals($r, $b, [System.StringComparison]::Ordinal)) { $from = 'server' }
    elseif ($null -ne $b -and [string]::Equals($s, $b, [System.StringComparison]::Ordinal) -and -not [string]::Equals($r, $b, [System.StringComparison]::Ordinal)) { $from = 'release' }
    else { $from = 'release'; $listed = $true }
    $value = $null
    if ($from -eq 'release') { $value = $r } elseif ($from -eq 'server') { $value = $s }
    if ($Detail) { return @{ Value = $value; From = $from; Listed = $listed } }
    return $value
}

function ConvertTo-SwishKindText {
    # A line read from a file of one kind (Read-SwishTextFile) as text for a file of another kind, so that the same
    # characters are written: between 'bytes' and 'utf8bom' nothing changes (the very same bytes); UTF-16 text goes
    # into those as UTF-8 bytes; their bytes go into UTF-16 read as UTF-8 (else ANSI).
    param([AllowEmptyString()][string]$Text, [string]$From, [string]$To)
    $fromWide = ($From -eq 'utf16le' -or $From -eq 'utf16be')
    $toWide = ($To -eq 'utf16le' -or $To -eq 'utf16be')
    if ($fromWide -eq $toWide) { return $Text }
    if ($fromWide) { return $script:SwishLatin1.GetString([System.Text.Encoding]::UTF8.GetBytes($Text)) }
    return (ConvertFrom-SwishRawText -Text $Text -Kind $From)
}

function Write-SwishMergeOut {
    # The write of the merged .env (Write-SwishFileAtomic); a failure is a clean one that names the file (ENV-7).
    param([string]$Path, [byte[]]$Bytes)
    try { Write-SwishFileAtomic -Path $Path -Bytes $Bytes }
    catch {
        $why = (Get-SwishErrorInfo $_).Message.TrimEnd('.')
        throw (New-SwishFailure -Message ('the merged settings file ' + $Path + ' could not be written (' + $why + '). Is another program holding it open, or is it a link to another file?'))
    }
}

function Merge-SwishEnvFile {
    # SPEC section 12:  Merge-SwishEnvFile -Server <path> -Release <path> [-Base <path>] -Out <path>
    # The hub's new .env = the release file's lines, where Get-SwishMergedEnvValue (one table) keeps the server's
    # value: then the server's line takes the place of the key's line(s); keys only the server has are appended
    # under '# --- kept from this server's previous .env (not in the release file) ---'. Byte-exact (spec 6.3):
    # every other line keeps its bytes, the release file's encoding and line endings are kept. A line that is not
    # blank / comment / KEY=value in the server or the release file: no merge - -Out gets the release file
    # unchanged and a WARNING says so (the server's previous .env is in the run's backup). -Out is written
    # atomically (it may be -Server itself). Shows key NAMES only: kept values as a line, keys where the release
    # value replaced a value changed on this server as a NOTE.
    # Returns @{ Merged (bool); KeptFromServer; ReleaseWins; ServerOnly (key names); Warning (the text of the WARNING
    # it has ALREADY given - the caller must not add it again; '' when none) }. A release file that is missing, or a
    # file that cannot be read, is a clean failure.
    param([string]$Server = '', [string]$Release = '', [string]$Base = '', [string]$Out = '')
    Assert-SwishMayChange -Command 'Merge-SwishEnvFile'
    if ([string]::IsNullOrEmpty($Out)) { throw (New-SwishFailure -Message 'Merge-SwishEnvFile: no -Out file was given') }
    $files = Read-SwishEnvMergeFiles -Server $Server -Release $Release -Base $Base
    $result = @{ Merged = $false; KeptFromServer = @(); ReleaseWins = @(); ServerOnly = @(); Warning = '' }
    $rel = $files.Release
    $srv = $files.Server
    if (-not $files.Merge) {
        $why = @()
        if (-not $srv.Usable) { $why += ($Server + ': ' + $srv.Problem) }
        if (-not $rel.Usable) { $why += ($Release + ': ' + $rel.Problem) }
        Write-SwishMergeOut -Path $Out -Bytes $rel.Bytes
        $result.Warning = 'settings: the .env files were not merged (' + ($why -join '; ') + '). The release file is used unchanged; values that only this server had are in the backup of its previous .env.'
        Add-SwishNote -Warning $result.Warning
        return $result
    }
    if ($files.Base.Exists -and -not $files.Base.Usable) {
        $result.Warning = 'settings: ' + $Base + ' could not be used (' + $files.Base.Problem + '): the merge treats every value that differs on this server as changed in the release too.'
        Add-SwishNote -Warning $result.Warning
    }
    $kept = New-Object System.Collections.ArrayList
    $wins = New-Object System.Collections.ArrayList
    $only = New-Object System.Collections.ArrayList
    $takeServer = New-Object System.Collections.Hashtable ([System.StringComparer]::Ordinal)
    foreach ($key in @($rel.Order)) {
        $decision = Get-SwishMergedEnvValue -Files $files -Key $key -Detail
        if ($decision.From -eq 'server') { $takeServer[$key] = $true; [void]$kept.Add($key) }
        if ($decision.Listed) { [void]$wins.Add($key) }
    }
    foreach ($key in @($srv.Order)) {
        if ($rel.Values.ContainsKey($key)) { continue }
        $decision = Get-SwishMergedEnvValue -Files $files -Key $key -Detail
        if ($decision.From -eq 'server') { [void]$only.Add($key) }
    }
    $text = New-Object System.Text.StringBuilder
    foreach ($line in @($rel.Lines)) {
        $body = [string]$line.Text
        if ($line.Kind -eq 'kv' -and $takeServer.ContainsKey([string]$line.Key)) {
            $body = ConvertTo-SwishKindText -Text ([string]$srv.Lines[[int]$srv.LastLine[[string]$line.Key]].Text) -From $srv.Kind -To $rel.Kind
        }
        [void]$text.Append($body + [string]$line.End)
    }
    if ($only.Count -gt 0) {
        $eol = [string]$rel.Eol
        if ($text.Length -gt 0 -and $text[$text.Length - 1] -ne [char]10) { [void]$text.Append($eol) }
        [void]$text.Append('# --- kept from this server''s previous .env (not in the release file) ---' + $eol)
        foreach ($key in @($only)) {
            [void]$text.Append((ConvertTo-SwishKindText -Text ([string]$srv.Lines[[int]$srv.LastLine[$key]].Text) -From $srv.Kind -To $rel.Kind) + $eol)
        }
    }
    Write-SwishMergeOut -Path $Out -Bytes (ConvertTo-SwishFileBytes -Text $text.ToString() -Kind $rel.Kind)
    $result.Merged = $true
    $result.KeptFromServer = @($kept.ToArray())
    $result.ReleaseWins = @($wins.ToArray())
    $result.ServerOnly = @($only.ToArray())
    if ($kept.Count -gt 0) { Write-SwishLine ('   Settings: kept the value of this server for ' + ($result.KeptFromServer -join ', ') + '.') }
    if ($only.Count -gt 0) { Write-SwishLine ('   Settings: kept the keys only this server has, at the end of the file: ' + ($result.ServerOnly -join ', ') + '.') }
    if ($wins.Count -gt 0) {
        Add-SwishNote ('settings: release value used for ' + ($result.ReleaseWins -join ', ') + ' (changed on this server and in the release); the previous server value is in the backup.')
    }
    return $result
}
