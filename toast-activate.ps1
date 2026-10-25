# toast-activate.ps1 — dsh-ding 通知点击激活处理器
# 点击 Windows 通知（toast/气泡）时被调用，直达对应会话。
# 两种输入格式（都支持）：
#   1. dsh-ding://open/<u>/<b>/<k>       —— toast 点击走快捷方式传参（主路径，u/b/k 为 base64url）
#   2. dsh-ding://open?u=<u>&b=<b>&k=<k> —— 手动打开协议链接（兼容旧格式）
# u = base64url(sessionId)，b = base64url(baseUrl)，k = base64url(宿主类型 desktop|web)
#
# 点击策略（v1.1.2 起）：不再"猜宿主决定开不开浏览器"，而是直接探接口
#   1) POST /dsh-ding/activate 成功且 clients >= 1 → 界面已就地切换（桌面版/网页版同一条路），
#      随后只负责"把窗口叫到前面"：desktop 用 dsh://open，web 用 Win32 尽力前置浏览器
#   2) 成功但 clients == 0 → 没有界面在跑：desktop 只聚焦应用（待处理请求会在界面连上后补发）；
#      web/未知 → 按老办法打开浏览器 ?dingOpen=
#   3) activate 不可用（旧宿主 404 / 403 / 网络失败）→ 退回老办法打开浏览器 ?dingOpen=
# 注意：本脚本必须保持 UTF-8 with BOM 编码（PowerShell 5.1 中文环境下无 BOM 会乱码）。

param(
    [string]$Uri,
    [switch]$DryRun   # 仅测试用：只记录"本来会做什么"，不产生任何副作用
)

# 诊断日志（排查点击跳转用；TEMP 下，写失败不影响功能）
$actLog = Join-Path $env:TEMP 'dsh-ding-activate.log'
function Write-ActLog {
    param([string]$Message)
    try { Add-Content -LiteralPath $actLog -Value ("[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message) -ErrorAction Stop } catch { }
}

Write-ActLog ("activate called, Uri=[{0}] dryRun={1}" -f $Uri, $DryRun.IsPresent)

# base64url -> UTF-8 字符串
function ConvertFrom-Base64Url {
    param([string]$Value)
    if ([string]::IsNullOrEmpty($Value)) { return "" }
    try {
        $b64 = $Value.Replace('-', '+').Replace('_', '/')
        $pad = (4 - ($b64.Length % 4)) % 4
        if ($pad -gt 0) { $b64 = $b64 + ('=' * $pad) }
        $bytes = [Convert]::FromBase64String($b64)
        return [Text.Encoding]::UTF8.GetString($bytes)
    } catch {
        return ""
    }
}

# 兜底：按 baseUrl 的监听端口查进程名判断宿主类型（只用于决定"怎么前置窗口"，不再决定开不开浏览器）
#   桌面版监听进程为 "DeepSeek Harness"，命令行 dsh web 为 "node"
function Get-HostKind {
    param([string]$BaseUrl)
    try {
        $uri = New-Object System.Uri $BaseUrl
        $port = $uri.Port
        if ($port -le 0) { return "" }
        $ownerPid = 0
        foreach ($line in (netstat -ano 2>$null)) {
            if ($line -match ":$port\s+\S+\s+LISTENING\s+(\d+)") { $ownerPid = [int]$matches[1]; break }
        }
        if ($ownerPid -le 0) { return "" }
        $proc = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
        if (-not $proc) { return "" }
        if ($proc.ProcessName -match 'DeepSeek.*Harness') { return 'desktop' }
        return 'web'
    } catch {
        return ""
    }
}

# 请宿主做"就地切换"：返回 @{ ok; clients; status }
function Invoke-Activate {
    param([string]$BaseUrl, [string]$SessionId)
    try {
        $payload = @{ session = $SessionId } | ConvertTo-Json -Compress
        $resp = Invoke-RestMethod -Uri ($BaseUrl.TrimEnd('/') + '/dsh-ding/activate') -Method Post -ContentType 'application/json' -Body $payload -TimeoutSec 5
        $clients = 0
        if ($resp -and $resp.ok) {
            try { if ($null -ne $resp.clients) { $clients = [int]$resp.clients } } catch { }
            return @{ ok = $true; clients = $clients; status = 200 }
        }
        return @{ ok = $false; clients = 0; status = 0 }
    } catch {
        $code = 0
        try { $code = [int]$_.Exception.Response.StatusCode } catch { }
        return @{ ok = $false; clients = 0; status = $code }
    }
}

# 尽力把浏览器窗口叫到前面（受 Windows 前台锁限制，可能只让任务栏闪一下）
function Set-BrowserForeground {
    try {
        if (-not ('DshDingWin32' -as [type])) {
            Add-Type -Namespace DshDing -Name Win32 -MemberDefinition @"
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool SetForegroundWindow(System.IntPtr hWnd);
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool ShowWindow(System.IntPtr hWnd, int nCmdShow);
"@ -ErrorAction Stop
        }
        $names = @('chrome','msedge','firefox','brave','vivaldi','opera','arc','chromium')
        $cands = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
            $names -contains $_.ProcessName.ToLower() -and $_.MainWindowHandle -ne 0
        })
        if ($cands.Count -eq 0) { return $false }
        $target = $cands | Where-Object { $_.MainWindowTitle -match 'DSH|DeepSeek' } | Select-Object -First 1
        if (-not $target) { $target = $cands | Select-Object -First 1 }
        if (-not $target) { return $false }
        [void][DshDing.Win32]::ShowWindow($target.MainWindowHandle, 9)
        [void][DshDing.Win32]::SetForegroundWindow($target.MainWindowHandle)
        return $true
    } catch {
        return $false
    }
}

if ([string]::IsNullOrEmpty($Uri)) { exit 0 }

try {
    $parsed = New-Object System.Uri $Uri
    $sessionB64 = ""
    $baseB64 = ""
    $kindB64 = ""

    # 路径/authority 格式：/open/<u>/<b>[/<k>]
    $segments = @($parsed.AbsolutePath.Split('/') | Where-Object { $_ -ne "" })
    if ($parsed.Host -eq "open" -and $segments.Count -ge 2) {
        $sessionB64 = $segments[0]
        $baseB64 = $segments[1]
        if ($segments.Count -ge 3) { $kindB64 = $segments[2] }
    } elseif ($segments.Count -ge 3 -and $segments[0] -eq "open") {
        $sessionB64 = $segments[1]
        $baseB64 = $segments[2]
        if ($segments.Count -ge 4) { $kindB64 = $segments[3] }
    } else {
        $query = $parsed.Query.TrimStart('?')
        $params = @{}
        foreach ($pair in $query.Split('&')) {
            if ($pair -match '^([^=]+)=(.*)$') {
                $params[$matches[1]] = [Uri]::UnescapeDataString($matches[2])
            }
        }
        if ($params.ContainsKey('u')) { $sessionB64 = $params['u'] }
        if ($params.ContainsKey('b')) { $baseB64 = $params['b'] }
        if ($params.ContainsKey('k')) { $kindB64 = $params['k'] }
    }

    $sessionId = ConvertFrom-Base64Url $sessionB64
    $baseUrl   = ConvertFrom-Base64Url $baseB64
    $hostKind  = ConvertFrom-Base64Url $kindB64

    if (-not ($baseUrl -and $sessionId)) {
        Write-ActLog ("parse failed: session=[{0}] base=[{1}]" -f $sessionId, $baseUrl)
        exit 0
    }

    $jumpUrl = $baseUrl.TrimEnd('/') + '/?dingOpen=' + $sessionB64
    if (-not $hostKind) { $hostKind = Get-HostKind $baseUrl }

    $act = Invoke-Activate $baseUrl $sessionId

    if (-not $act.ok) {
        # 旧宿主（没有 activate 路由）或其它失败：保持 1.1.0 之前的行为
        Write-ActLog ("activate unavailable (status={0} kind={1}); opening [{2}]" -f $act.status, $hostKind, $jumpUrl)
        if (-not $DryRun) { Start-Process $jumpUrl }
        exit 0
    }

    if ($act.clients -ge 1) {
        # 界面已就地切换，不新开窗口
        Write-ActLog ("ACTION focus-window (clients={0} kind={1})" -f $act.clients, $hostKind)
        if ($hostKind -eq 'desktop') {
            if (-not $DryRun) { try { Start-Process 'dsh://open' } catch { } }
        } else {
            if (-not $DryRun) { [void](Set-BrowserForeground) }
        }
        exit 0
    }

    # 已登记但当前没有界面连接
    if ($hostKind -eq 'desktop') {
        Write-ActLog ("ACTION focus-app-only (clients=0 kind=desktop); pending replays on connect")
        if (-not $DryRun) { try { Start-Process 'dsh://open' } catch { } }
        exit 0
    }
    Write-ActLog ("ACTION open-browser (clients=0 kind={0}) -> {1}" -f $hostKind, $jumpUrl)
    if (-not $DryRun) { Start-Process $jumpUrl }
    exit 0
} catch {
    Write-ActLog ("activate ERROR: " + $_.Exception.Message)
}

exit 0
