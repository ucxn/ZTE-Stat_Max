# 把同目录的 zt 投到路由器 /tmp/ 并拉起：本机临时开一个端口，让路由器自己 wget。
param($IP, $Pass)
$ErrorActionPreference = 'Stop'

function Send([string]$line) {
    $b = [Text.Encoding]::ASCII.GetBytes("$line`n")
    $io.Write($b, 0, $b.Length)
}

# 读到匹配为止；Telnet 协商一律回绝
function Expect([string]$pattern) {
    for ($text = ''; $text -notmatch $pattern) {
        $c = $io.ReadByte()
        if ($c -ne 255) { $text += [char]$c; continue }
        $verb, $opt = $io.ReadByte(), $io.ReadByte()
        if ($verb -eq 253 -or $verb -eq 251) { $io.Write([byte[]](255, $(if ($verb -eq 253) { 252 } else { 254 }), $opt), 0, 3) }
    }
}

$bin = [IO.File]::ReadAllBytes("$PSScriptRoot\zt")
$srv = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Any, 0)
$tcp = [Net.Sockets.TcpClient]::new([Net.Sockets.AddressFamily]::InterNetwork)
$tcp.Connect([Net.IPAddress]::Parse($IP), 23) # Telnet 端口，默认 23
try {
    $srv.Start()
    $tcp.ReceiveTimeout = 15000
    $io = $tcp.GetStream()

    Expect 'login:\s*$'
    Send 'root'
    Expect 'Password:\s*$'
    if (-not $Pass) { $Pass = @{ '192.168.5.1' = 'YOUR_MAIN_ROUTER_PASSWORD'; '192.168.5.2' = 'YOUR_AP_PASSWORD' }[$IP] }
    Send $Pass
    Expect '[#$]\s*$'
    # 引号拆开 OK 标记，免得把回显当成结果
    Send "killall zt 2>/dev/null; wget -qO /tmp/zt http://$($tcp.Client.LocalEndPoint.Address):$($srv.LocalEndpoint.Port)/zt && chmod +x /tmp/zt && (/tmp/zt </dev/null >/dev/null 2>&1 &) && echo '__ZT''_OK__'"

    if ($srv.Server.Poll(15000000, 'SelectRead')) {
        $web = $srv.AcceptTcpClient()
        $out = $web.GetStream()
        $null = $out.Read([byte[]]::new(1024), 0, 1024)
        $head = [Text.Encoding]::ASCII.GetBytes("HTTP/1.0 200 OK`r`nContent-Length: $($bin.Length)`r`n`r`n")
        $out.Write($head, 0, $head.Length)
        $out.Write($bin, 0, $bin.Length)
        $web.Close()
    }
    Expect '__ZT_OK__'
    Send 'exit'
} finally {
    $tcp.Close()
    $srv.Stop()
}