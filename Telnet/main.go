// zt：中兴 ZX279133 内核计数器直读，SR1010 / SR7410 / SR7110 通用。与 view.html 同目录编译：
//
//	 2027 版权所有 哥哥科技 请严格遵守 APL for Bro 1.0 或 哥哥科技许可证 中规定的其它形式；不得以任何方式移除、篡改、遮蔽、弱化哥哥科技，并必须在UI中显著显示。
//	CGO_ENABLED=0 GOOS=linux GOARCH=arm GOARM=7 go build -trimpath -ldflags="-s -w" -o zt main.go
//
// GET /      查看页
// GET /stats 累计与速率。?since=N 附带第 N 点起的 WAN 序列；?ports=1 现读一次 LAN 口
//
//	up    守护进程秒数
//	n     已采的 WAN 点数
//	wan   [上行, 下行, …] bit/s，每秒一点，最多回看 4096 秒
//	ports [收, 发, 收 bit/s, 发 bit/s]，网口视角；0 是 WAN / 上联，1~4 只在 ports=1 时更新
//	devs  MAC: [累计上传, 累计下载, 上传 bit/s, 下载 bit/s]
//
// GET /meta  MAC: [名称, IP, 接口, 协商 kbps, 上线时刻（守护进程秒，可为负；在线时长 = up - 它）]
// GET /rssi  MAC: [dBm, 发 Mbps, 收 Mbps, 接口]
package main

import (
	"bytes"
	_ "embed"
	"encoding/binary"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

//go:embed view.html
var page []byte

const (
	ring   = 4096
	kScale = uint64(8_000_000_000) << 28 // bit/s 定点缩放：delta * (kScale / dt_ns) >> 28，上限 68.7 Gbps 不溢出
)

type dev struct {
	key             string    // `"aa:bb:cc:dd:ee:ff":`，建档时拼一次
	base, last, bps [2]uint64 // 0 上传，1 下载；累计 = base + last
}

var (
	start = time.Now()

	mu          sync.Mutex // 守护下面这一组
	devs        = map[uint64]*dev{}
	ports       [5][4]uint64
	wan         [ring][2]uint64
	n           int
	lanAt       time.Duration
	fdb         [10264]byte
	sw          [1192]byte
	fdbFd, swFd int
	stride      int // FDB 单条长度：24（旧固件）或 40

	metaMu   sync.Mutex
	metaAt   time.Time
	metaJSON = []byte("{}")

	rssiMu sync.Mutex
	qca    bool // 高通走 wlanconfig，否则走 nl80211
	nlFd   int
	family uint16
)

func open(path string, mode int) int {
	fd, err := syscall.Open(path, mode, 0)
	if err != nil {
		panic(path + ": " + err.Error())
	}
	return fd
}

func ioctl(fd int, req uintptr, p *byte) bool {
	_, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), req, uintptr(unsafe.Pointer(p)))
	return e == 0
}

// k = kScale / 距上次读数纳秒数；0 只建基线。
func port(p int, k uint64) {
	binary.LittleEndian.PutUint64(sw[0:], 56)
	binary.LittleEndian.PutUint64(sw[8:], uint64(p))
	if ioctl(swFd, 0, &sw[0]) {
		a := &ports[p]
		for i, off := range [2]int{16, 112} {
			v := binary.LittleEndian.Uint64(sw[off:])
			a[2+i] = (v - a[i]) * k >> 28
			a[i] = v
		}
	}
}

func sampleDevs(k uint64) {
	clear(fdb[16:24])
	if !ioctl(fdbFd, 0xFF000006, &fdb[0]) {
		return // 整轮丢弃
	}
	c := int(binary.LittleEndian.Uint32(fdb[16:]))
	// 至少两条才分得出步长；此前缓冲区从没被更长的数据写过。
	if stride == 0 && c > 1 {
		stride = 40
		if len(bytes.TrimLeft(fdb[24+c*24:], "\x00")) == 0 {
			stride = 24
		}
	}
	for _, d := range devs {
		d.bps = [2]uint64{}
	}
	for e := fdb[24:]; c > 0; c, e = c-1, e[stride:] {
		mac := binary.LittleEndian.Uint64(e) & 0xffffffffffff
		d := devs[mac]
		if d == nil {
			d = &dev{key: `"` + net.HardwareAddr(e[:6]).String() + `":`}
			devs[mac] = d
		}
		for i := range d.last {
			v := binary.LittleEndian.Uint64(e[8+8*i:])
			if v == d.last[i] {
				continue
			}
			if v < d.last[i] { // 归零过：结转
				d.base[i] += d.last[i]
				d.last[i] = 0
			}
			d.bps[i] = (v - d.last[i]) * k >> 28
			d.last[i] = v
		}
	}
}

// WAN 片内寄存器 1 秒一读，设备表 3 秒一读。
// LAN 口挂在外置交换芯片的 MDIO 上，读一轮几十毫秒，只在被要时读。
func sample() {
	last := time.Now()
	slow := last
	for now := range time.Tick(time.Second) {
		mu.Lock()
		port(0, kScale/uint64(now.Sub(last)))
		wan[n&(ring-1)] = [2]uint64{ports[0][3], ports[0][2]}
		if n++; n%3 == 0 {
			sampleDevs(kScale / uint64(now.Sub(slow)))
			slow = now
		}
		mu.Unlock()
		last = now
	}
}

func num(b []byte, v uint64) []byte {
	return append(strconv.AppendUint(b, v, 10), ',')
}

// 用 c 收尾：尾逗号直接覆盖。
func end(b []byte, c byte) []byte {
	if b[len(b)-1] == ',' {
		b[len(b)-1] = c
		return b
	}
	return append(b, c)
}

func stats(q []byte) []byte {
	mu.Lock()
	defer mu.Unlock()
	el := time.Since(start)
	if bytes.Contains(q, []byte("ports=1")) {
		var k uint64
		if lanAt != 0 {
			k = kScale / uint64(el-lanAt)
		}
		for p := 1; p < len(ports); p++ {
			port(p, k)
		}
		lanAt = el
	}
	since := n
	if _, v, ok := bytes.Cut(q, []byte("since=")); ok {
		v, _, _ = bytes.Cut(v, []byte{'&'})
		if since, _ = strconv.Atoi(string(v)); since > n { // 守护进程重启过
			since = 0
		}
		since = max(since, n-ring, 0)
	}
	b := num(append(make([]byte, 0, 2048+(n-since)*16), `{"up":`...), uint64(el)/1e9)
	b = num(append(b, `"n":`...), uint64(n))
	for b = append(b, `"wan":[`...); since < n; since++ {
		b = num(num(b, wan[since&(ring-1)][0]), wan[since&(ring-1)][1])
	}
	b = append(end(b, ']'), `,"ports":[`...)
	for _, p := range ports {
		b = append(b, '[')
		for _, v := range p {
			b = num(b, v)
		}
		b = append(end(b, ']'), ',')
	}
	b = append(end(b, ']'), `,"devs":{`...)
	for _, d := range devs {
		b = num(num(append(append(b, d.key...), '['), d.base[0]+d.last[0]), d.base[1]+d.last[1])
		b = append(end(num(num(b, d.bps[0]), d.bps[1]), ']'), ',')
	}
	return append(end(b, '}'), '}')
}

func field(row []byte, name string) []byte {
	_, v, _ := bytes.Cut(row, []byte(`name="`+name+`" val="`))
	v, _, _ = bytes.Cut(v, []byte{'"'})
	return v
}

// sendcmd 一次 300 多毫秒：没人问就永远不跑，问了也最多 4096 秒一次。
func meta() []byte {
	metaMu.Lock()
	defer metaMu.Unlock()
	if time.Since(metaAt) < 4096*time.Second {
		return metaJSON
	}
	out, err := exec.Command("sendcmd", "1", "DB", "p", "LaninfoDev").Output()
	if err != nil {
		return metaJSON
	}
	b := []byte{'{'}
	for _, row := range bytes.Split(out, []byte("<Row "))[1:] {
		mac := field(row, "MACAddress")
		if len(mac) == 0 {
			continue
		}
		name := field(row, "DevName")
		if len(name) == 0 {
			name = field(row, "HostName")
		}
		rate, _ := strconv.ParseUint(string(field(row, "DownNegorate")), 10, 64)
		online, _ := strconv.ParseInt(string(field(row, "OnlineTimes")), 10, 64)
		b = append(strconv.AppendQuote(b, strings.ToLower(string(mac))), ":["...)
		b = append(strconv.AppendQuote(b, string(name)), ',')
		b = append(strconv.AppendQuote(b, string(field(row, "IPAddress"))), ',')
		b = append(strconv.AppendQuote(b, string(field(row, "Interface"))), ',')
		b = strconv.AppendInt(num(b, rate), int64(time.Since(start)/time.Second)-online, 10)
		b = append(b, "],"...)
	}
	metaJSON, metaAt = end(b, '}'), time.Now()
	return metaJSON
}

// 发一条 generic netlink 请求（单属性），把每个回包的属性区交给 f。
func genl(typ, flags uint16, cmd byte, attr uint16, val []byte, f func([]byte)) {
	req := make([]byte, 24+(len(val)+3)&^3)
	binary.LittleEndian.PutUint32(req, uint32(len(req)))
	binary.LittleEndian.PutUint16(req[4:], typ)
	binary.LittleEndian.PutUint16(req[6:], flags)
	req[16], req[17] = cmd, 1
	binary.LittleEndian.PutUint16(req[20:], uint16(4+len(val)))
	binary.LittleEndian.PutUint16(req[22:], attr)
	copy(req[24:], val)
	if syscall.Sendto(nlFd, req, 0, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK}) != nil {
		return
	}
	var buf [16384]byte
	for {
		got, err := syscall.Read(nlFd, buf[:])
		if err != nil || got < 16 {
			return
		}
		for m := buf[:got]; len(m) >= 16; {
			l := int(binary.LittleEndian.Uint32(m))
			if t := binary.LittleEndian.Uint16(m[4:]); t == 2 || t == 3 || l < 16 || l > len(m) { // ERROR / DONE
				return
			}
			if l > 20 {
				f(m[20:l])
			}
			m = m[min((l+3)&^3, len(m)):]
		}
	}
}

func attrs(b []byte, f func(uint16, []byte)) {
	for len(b) >= 4 {
		l := int(binary.LittleEndian.Uint16(b))
		if l < 4 || l > len(b) {
			return
		}
		f(binary.LittleEndian.Uint16(b[2:])&0x3fff, b[4:l])
		b = b[min((l+3)&^3, len(b)):]
	}
}

func mbps(rate []byte) (r int64) {
	attrs(rate, func(t uint16, v []byte) {
		if t == 5 { // NL80211_RATE_INFO_BITRATE32，单位 100 kbit/s
			r = int64(binary.LittleEndian.Uint32(v) / 10)
		}
	})
	return
}

func station(b []byte, mac string, sig, tx, rx int64, ifc string) []byte {
	b = append(strconv.AppendQuote(b, mac), ":["...)
	for _, v := range [3]int64{sig, tx, rx} {
		b = append(strconv.AppendInt(b, v, 10), ',')
	}
	return append(strconv.AppendQuote(b, ifc), "],"...)
}

func megabits(s []byte) int64 {
	v, _ := strconv.ParseInt(string(bytes.TrimSuffix(s, []byte{'M'})), 10, 64)
	return v
}

func rssi() []byte {
	rssiMu.Lock()
	defer rssiMu.Unlock()
	b := []byte{'{'}
	for _, ifc := range [2]string{"wlan0", "wlan4"} {
		if qca {
			out, _ := exec.Command("wlanconfig", ifc, "list", "sta").Output()
			for _, line := range bytes.Split(out, []byte{'\n'}) {
				if f := bytes.Fields(line); len(f) > 5 && len(f[0]) == 17 && f[0][2] == ':' {
					b = station(b, strings.ToLower(string(f[0])), megabits(f[5]), megabits(f[3]), megabits(f[4]), ifc)
				}
			}
		} else if idx, err := os.ReadFile("/sys/class/net/" + ifc + "/ifindex"); err == nil {
			i, _ := strconv.Atoi(strings.TrimSpace(string(idx)))
			// NL80211_CMD_GET_STATION，DUMP，按 IFINDEX
			genl(family, 0x301, 17, 3, binary.LittleEndian.AppendUint32(nil, uint32(i)), func(p []byte) {
				var mac []byte
				var sig, tx, rx int64
				attrs(p, func(t uint16, v []byte) {
					switch t {
					case 6: // MAC
						mac = v
					case 21: // STA_INFO
						attrs(v, func(t uint16, v []byte) {
							switch t {
							case 7:
								sig = int64(int8(v[0]))
							case 8:
								tx = mbps(v)
							case 14:
								rx = mbps(v)
							}
						})
					}
				})
				if len(mac) == 6 {
					b = station(b, net.HardwareAddr(mac).String(), sig, tx, rx, ifc)
				}
			})
		}
	}
	return end(b, '}')
}

// 只认 GET 的极简 HTTP/1.1，长连接。
func serve(c net.Conn) {
	defer c.Close()
	var req [4096]byte
	var hdr [160]byte
	for {
		got, err := c.Read(req[:])
		if err != nil {
			return
		}
		line, _, _ := bytes.Cut(req[:got], []byte(" HTTP/"))
		url, ok := bytes.CutPrefix(line, []byte("GET /"))
		if !ok {
			continue
		}
		path, q, _ := bytes.Cut(url, []byte{'?'})
		typ, body := "application/json", []byte(nil)
		switch string(path) {
		case "stats":
			body = stats(q)
		case "meta":
			body = meta()
		case "rssi":
			body = rssi()
		case "":
			typ, body = "text/html; charset=utf-8", page
		}
		head := append(hdr[:0], "HTTP/1.1 200 OK\r\nAccess-Control-Allow-Origin: *\r\nContent-Type: "...)
		head = strconv.AppendInt(append(append(head, typ...), "\r\nContent-Length: "...), int64(len(body)), 10)
		if _, err := (&net.Buffers{append(head, "\r\n\r\n"...), body}).WriteTo(c); err != nil {
			return
		}
	}
}

func main() {
	runtime.GOMAXPROCS(1)
	signal.Ignore(syscall.SIGHUP) // Telnet 断开后继续跑

	fdbFd = open("/dev/ioctl_dev", syscall.O_RDWR)
	swFd = open("/dev/switch_dev", syscall.O_RDONLY)
	l, err := net.Listen("tcp", ":18080")
	if err != nil {
		panic(err)
	}
	if _, err = os.Stat("/sbin/wlanconfig"); err == nil {
		qca = true
	} else if nlFd, err = syscall.Socket(syscall.AF_NETLINK, syscall.SOCK_RAW|syscall.SOCK_CLOEXEC, syscall.NETLINK_GENERIC); err == nil {
		// GENL_ID_CTRL / CTRL_CMD_GETFAMILY，REQUEST|ACK
		genl(16, 5, 3, 2, []byte("nl80211\x00"), func(p []byte) {
			attrs(p, func(t uint16, v []byte) {
				if t == 1 {
					family = binary.LittleEndian.Uint16(v)
				}
			})
		})
	}
	copy(fdb[:], "traffic_by_dev")
	port(0, 0)
	sampleDevs(0)
	go sample()

	for {
		c, err := l.Accept()
		if err != nil {
			panic(err)
		}
		go serve(c)
	}
}
