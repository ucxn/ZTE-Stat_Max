$env:CGO_ENABLED = '0'
$env:GOOS = 'linux'
$env:GOARCH = 'arm'
$env:GOARM = '7'
go build -trimpath -ldflags='-s -w' -o "$PSScriptRoot\zt" "$PSScriptRoot\main.go"