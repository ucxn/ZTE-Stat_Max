# Home Server 常驻：每 5 分钟对齐整点拉一次，原样落盘；拉不到就重新投放。
$hosts = @('192.168.5.1') # 如有并联 AP 可追加，如 '192.168.5.1', '192.168.5.2'
$seq = @{}
$dir = "$PSScriptRoot\log"
$null = New-Item $dir -ItemType Directory -Force
while ($true) {
    foreach ($h in $hosts) {
        try {
            $json = (Invoke-WebRequest "http://${h}:18080/stats?since=$([int]$seq[$h])&ports=1" -UseBasicParsing).Content
            [IO.File]::AppendAllText("$dir\$h-$(Get-Date -Format yyyyMMdd).jsonl", "{`"t`":$([DateTimeOffset]::Now.ToUnixTimeSeconds()),`"d`":$json}`n")
            $meta = "$dir\$h-$(Get-Date -Format yyyyMMdd).meta.json"
            if (!(Test-Path $meta)) { Invoke-WebRequest "http://${h}:18080/meta" -UseBasicParsing -OutFile $meta }
            if ($json -match '"n":(\d+)') { $seq[$h] = $Matches[1] }
        }
        catch { try { & "$PSScriptRoot\deploy.ps1" $h } catch { "$h $_" } } # 一台投放失败不能带崩整个循环
    }
    Start-Sleep (300 - [DateTimeOffset]::Now.ToUnixTimeSeconds() % 300)
}