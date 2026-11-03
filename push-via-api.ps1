# push-via-api.ps1 — 把整个工作树推送到 GitHub（单提交快照）
#
# 背景：本机 PowerShell 环境变量存在 HTTPS_PROXY/https_proxy 大小写重复，
# 导致 git 的网络子进程静默崩溃（exit 1 无输出）。此脚本走 GitHub API 完成推送，
# 不依赖 git 网络；凭证从 ~/.git-credentials 读取，仅内存使用、不打印、不落盘。
#
# 编码注意：PS 5.1 的 Invoke-RestMethod 对字符串 body 默认按 Latin-1 发送，
# 中文会乱码。必须用 ContentType "application/json; charset=utf-8"。
# 字节[] body 会被 GitHub blob 接口拒绝（422 missing_field），不要用。
#
# 用法： powershell -File push-via-api.ps1 -Message "提交说明"
#
# 注意：每次推送是全量快照提交（等价于 git commit -A + push）。

param([Parameter(Mandatory = $true)][string]$Message)

$ErrorActionPreference = "Stop"
$repo = "gzxmren/dy-video"
$root = $PSScriptRoot
$CT = "application/json; charset=utf-8"

# 凭证（内存中临时读取）
$credLine = Get-Content "$env:USERPROFILE/.git-credentials" | Where-Object { $_ -match "github\.com" } | Select-Object -First 1
$pair = ([regex]::Match($credLine, "://([^@]+)@")).Groups[1].Value
$pairToken = $pair.Substring($pair.IndexOf(":") + 1)
$H = @{ Authorization = "Bearer $pairToken"; Accept = "application/vnd.github+json"; "User-Agent" = "push-via-api" }
$base = "https://api.github.com/repos/$repo"

# 当前远程指向
$ref = Invoke-RestMethod -Uri "$base/git/refs/heads/main" -Headers $H -TimeoutSec 30
$parentSha = $ref.object.sha
$parentCommit = Invoke-RestMethod -Uri "$base/git/commits/$parentSha" -Headers $H -TimeoutSec 30
$baseTree = $parentCommit.tree.sha

# 文件清单（与 .gitignore 一致的排除规则）
$files = Get-ChildItem $root -Recurse -File | Where-Object {
    $rel = $_.FullName.Substring($root.Length + 1).Replace("\", "/")
    ($rel -notmatch "^\.wrangler/") -and ($rel -notmatch "^node_modules/") -and
    ($rel -notmatch "^\.env$") -and ($rel -notmatch "\.log$") -and
    ($rel -notmatch "^\.workbuddy/") -and ($rel -notmatch "^\.git/") -and
    ($rel -notmatch "^push_out\.txt$") -and ($rel -notmatch "^git_(err|out)\.txt$")
}

# 建 blob
$tree = @()
foreach ($f in $files) {
    $rel = $f.FullName.Substring($root.Length + 1).Replace("\", "/")
    $b64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($f.FullName))
    $bodyStr = @{ content = $b64; encoding = "base64" } | ConvertTo-Json -Compress
    $b = Invoke-RestMethod -Uri "$base/git/blobs" -Method Post -Headers $H `
        -Body $bodyStr -ContentType $CT -TimeoutSec 30
    $tree += @{ path = $rel; mode = "100644"; type = "blob"; sha = $b.sha }
}

# 与远程上一提交对比，无变化则跳过（recursive=1 必须加，否则只对比到顶层目录）
$parentTree = Invoke-RestMethod -Uri "$base/git/trees/$baseTree`?recursive=1" -Headers $H -TimeoutSec 30
$parentMap = @{}
$parentTree.tree | Where-Object { $_.type -eq "blob" } | ForEach-Object { $parentMap[$_.path] = $_.sha }
$newMap = @{}
$tree | ForEach-Object { $newMap[$_.path] = $_.sha }

$changed = @()
foreach ($k in $newMap.Keys) { if (-not $parentMap.ContainsKey($k) -or $parentMap[$k] -ne $newMap[$k]) { $changed += $k } }
foreach ($k in $parentMap.Keys) { if (-not $newMap.ContainsKey($k)) { $changed += "$k (deleted)" } }

if ($changed.Count -eq 0) {
    Write-Output "No changes, skip push."
    exit 0
}

# 快照提交 + 更新 main
$t = Invoke-RestMethod -Uri "$base/git/trees" -Method Post -Headers $H `
    -Body (@{ base_tree = $baseTree; tree = $tree } | ConvertTo-Json -Depth 5 -Compress) `
    -ContentType $CT -TimeoutSec 30
$c = Invoke-RestMethod -Uri "$base/git/commits" -Method Post -Headers $H `
    -Body (@{ message = $Message; tree = $t.sha; parents = @($parentSha) } | ConvertTo-Json -Compress) `
    -ContentType $CT -TimeoutSec 30
Invoke-RestMethod -Uri "$base/git/refs/heads/main" -Method Patch -Headers $H `
    -Body (@{ sha = $c.sha; force = $true } | ConvertTo-Json -Compress) `
    -ContentType $CT -TimeoutSec 30 | Out-Null

Write-Output ("Pushed commit " + $c.sha.Substring(0, 7) + " (" + $files.Count + " files, " + $changed.Count + " changed): " + $Message)
$changed | ForEach-Object { Write-Output ("  " + $_) }
