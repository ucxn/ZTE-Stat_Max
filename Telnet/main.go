// zt：中兴 ZX279133 内核计数器直读，SR1010 / SR7410 / SR7110 通用。与 view.html 同目录编译：
//
//	 2027 版权所有 哥哥科技 请严格遵守 APL for Bro 1.0 或 哥哥科技许可证 中规定的其它形式；不得以任何方式移除、篡改、遮蔽、弱化哥哥科技，并必须在UI中显著显示。
//		CGO_ENABLED=0 GOOS=linux GOARCH=arm GOARM=7 go build -trimpath -ldflags="-s -w" -o zt main.go
//
// GET /               查看页
// GET /meta           设备元信息（启动与每 4096 秒刷新一次），MAC: [备注或主机名, IP, 接口, 协商速率kbps]
// GET /rssi           按需实时无线信号（平时 0 开销），MAC: [RSSI(dBm), TxMbps, RxMbps, 接口]
// GET /stats?since=N  N = 上次返回的 n；不带 since 就不发 WAN 序列
//
//	up    守护进程已运行秒数（变小 = 重启过）
//	n     已采的 WAN 点数
//	wan   [上行, 下行, 上行, 下行, …] bit/s，每秒一点，最多回看 4096 秒
//	ports [收, 发, 收 bit/s, 发 bit/s]，以网口自己为视角；0 口是 WAN / 上联
//	devs  MAC: [累计上传, 累计下载, 上传 bit/s, 下载 bit/s]
package main

import (
	"bytes"
	_ "embed"
	"encoding/binary"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

//go:embed view.html
var page []byte

const ring = 4096

type dev struct{ base, last, bps [2]uint64 } // 0 上传，1 下载；累计 = base + last

var (
	mu          sync.Mutex
	start       = time.Now()
	devs        = map[[6]byte]*dev{}
	ports       [5][4]uint64
	wan         [ring][2]uint64
	n           int
	fdb         [10264]byte
	sw          [1192]byte
	fdbFd, swFd int
	stride      int // FDB 单条长度：24（旧固件）或 40
	meta        = []byte("{}")
	hasWlanCfg  bool
	nl80211ID   uint16
)

func ioctl(fd int, req uintptr, p *byte) bool {
	_, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), req, uintptr(unsafe.Pointer(p)))
	return e == 0
}

// k = 8 / 距上一帧秒数；首帧传 0，只建基线。
func samplePorts(k float64) {
	for p := range ports {
		binary.LittleEndian.PutUint64(sw[0:], 56)
		binary.LittleEndian.PutUint64(sw[8:], uint64(p))
		if ioctl(swFd, 0, &sw[0]) {
			for i, off := range [2]int{16, 112} {
				v := binary.LittleEndian.Uint64(sw[off:])
				ports[p][2+i] = uint64(float64(v-ports[p][i]) * k)
				ports[p][i] = v
			}
		}
	}
}

func sampleDevs(k float64) {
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
		d := devs[[6]byte(e)]
		if d == nil {
			d = &dev{}
			devs[[6]byte(e)] = d
		}
		for i := range d.last {
			v := binary.LittleEndian.Uint64(e[8+8*i:])
			if v < d.last[i] { // 归零过：结转
				d.base[i] += d.last[i]
				d.last[i] = 0
			}
			d.bps[i] = uint64(float64(v-d.last[i]) * k)
			d.last[i] = v
		}
	}
}

func list(b []byte, v ...uint64) []byte {
	b = append(b, '[')
	for _, x := range v {
		b = append(strconv.AppendUint(b, x, 10), ',')
	}
	b[len(b)-1] = ']'
	return b
}

func stats(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query().Get("since")
	mu.Lock()
	since := n
	if q != "" {
		if since, _ = strconv.Atoi(q); since > n { // 守护进程重启过
			since = 0
		}
		since = max(since, n-ring, 0)
	}
	b := strconv.AppendInt([]byte(`{"up":`), int64(time.Since(start)/time.Second), 10)
	b = strconv.AppendInt(append(b, `,"n":`...), int64(n), 10)
	b = append(b, `,"wan":[`...)
	for ; since < n; since++ {
		b = append(strconv.AppendUint(b, wan[since&(ring-1)][0], 10), ',')
		b = append(strconv.AppendUint(b, wan[since&(ring-1)][1], 10), ',')
	}
	b = append(append(bytes.TrimSuffix(b, []byte(",")), ']'), `,"ports":[`...)
	for _, p := range ports {
		b = append(list(b, p[:]...), ',')
	}
	b[len(b)-1] = ']'
	b = append(b, `,"devs":{`...)
	for m, d := range devs {
		b = append(append(append(b, '"'), net.HardwareAddr(m[:]).String()...), `":`...)
		b = append(list(b, d.base[0]+d.last[0], d.base[1]+d.last[1], d.bps[0], d.bps[1]), ',')
	}
	mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Write(append(bytes.TrimSuffix(b, []byte(",")), "}}"...))
}

func dmVal(row []byte, name string) string {
	k := []byte(`name="` + name + `" val="`)
	i := bytes.Index(row, k)
	if i < 0 {
		return ""
	}
	s := row[i+len(k):]
	if j := bytes.IndexByte(s, '"'); j >= 0 {
		return string(s[:j])
	}
	return ""
}

func loadMeta() {
	out, err := exec.Command("sendcmd", "1", "DB", "p", "LaninfoDev").Output()
	if err != nil {
		return
	}
	b := []byte("{")
	for _, row := range bytes.Split(out, []byte("<Row "))[1:] {
		mac := dmVal(row, "MACAddress")
		if mac == "" {
			continue
		}
		name := dmVal(row, "DevName")
		if name == "" {
			name = dmVal(row, "HostName")
		}
		rate, _ := strconv.ParseUint(dmVal(row, "DownNegorate"), 10, 64)
		b = append(strconv.AppendQuote(b, string(bytes.ToLower([]byte(mac)))), ":["...)
		b = append(strconv.AppendQuote(b, name), ',')
		b = append(strconv.AppendQuote(b, dmVal(row, "IPAddress")), ',')
		b = append(strconv.AppendQuote(b, dmVal(row, "Interface")), ',')
		b = append(strconv.AppendUint(b, rate, 10), "],"...)
	}
	b = append(bytes.TrimSuffix(b, []byte(",")), '}')
	mu.Lock()
	meta = b
	mu.Unlock()
}

func nlAttr(b []byte, fn func(typ uint16, v []byte)) {
	for len(b) >= 4 {
		l := int(binary.LittleEndian.Uint16(b))
		if l < 4 || l > len(b) {
			break
		}
		fn(binary.LittleEndian.Uint16(b[2:])&0x3fff, b[4:l])
		if l = (l + 3) &^ 3; l > len(b) {
			break
		}
		b = b[l:]
	}
}

func nlRateMbps(b []byte) (mbps uint64) {
	nlAttr(b, func(t uint16, v []byte) {
		if t == 7 && len(v) >= 4 {
			mbps = uint64(binary.LittleEndian.Uint32(v)) / 10
		} else if t == 1 && len(v) >= 2 && mbps == 0 {
			mbps = uint64(binary.LittleEndian.Uint16(v)) / 10
		}
	})
	return
}

func nlResolve() uint16 {
	fd, err := syscall.Socket(syscall.AF_NETLINK, syscall.SOCK_RAW|syscall.SOCK_CLOEXEC, 16)
	if err != nil {
		return 0
	}
	defer syscall.Close(fd)
	if syscall.Bind(fd, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK}) != nil {
		return 0
	}
	var req [32]byte
	binary.LittleEndian.PutUint32(req[0:], 32)
	binary.LittleEndian.PutUint16(req[4:], 16)  // GENL_ID_CTRL
	binary.LittleEndian.PutUint16(req[6:], 5)   // NLM_F_REQUEST | NLM_F_ACK
	req[16], req[17] = 3, 1                     // CTRL_CMD_GETFAMILY, v1
	binary.LittleEndian.PutUint16(req[20:], 12) // nlattr len: 4 + 8
	binary.LittleEndian.PutUint16(req[22:], 2)  // CTRL_ATTR_FAMILY_NAME
	copy(req[24:], "nl80211\x00")
	if syscall.Sendto(fd, req[:], 0, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK}) != nil {
		return 0
	}
	var buf [4096]byte
	n, _, err := syscall.Recvfrom(fd, buf[:], 0)
	if err != nil || n < 20 {
		return 0
	}
	var id uint16
	nlAttr(buf[20:n], func(t uint16, v []byte) {
		if t == 1 && len(v) >= 2 {
			id = binary.LittleEndian.Uint16(v)
		}
	})
	return id
}

func rssi(w http.ResponseWriter, _ *http.Request) {
	b := []byte("{")
	ifaces, _ := net.Interfaces()
	if hasWlanCfg {
		for _, ifc := range ifaces {
			if !strings.HasPrefix(ifc.Name, "wlan") || ifc.Flags&net.FlagUp == 0 {
				continue
			}
			out, err := exec.Command("wlanconfig", ifc.Name, "list", "sta").Output()
			if err != nil {
				continue
			}
			for _, line := range strings.Split(string(out), "\n") {
				if len(line) < 17 || line[2] != ':' || line[5] != ':' {
					continue
				}
				f := strings.Fields(line)
				if len(f) < 6 {
					continue
				}
				tx, _ := strconv.ParseUint(strings.TrimSuffix(f[3], "M"), 10, 64)
				rx, _ := strconv.ParseUint(strings.TrimSuffix(f[4], "M"), 10, 64)
				sig, _ := strconv.ParseInt(f[5], 10, 64)
				b = append(strconv.AppendQuote(b, strings.ToLower(f[0])), ":["...)
				b = append(strconv.AppendInt(b, sig, 10), ',')
				b = append(strconv.AppendUint(b, tx, 10), ',')
				b = append(strconv.AppendUint(b, rx, 10), ',')
				b = append(strconv.AppendQuote(b, ifc.Name), "],"...)
			}
		}
	} else if nl80211ID != 0 {
		if fd, err := syscall.Socket(syscall.AF_NETLINK, syscall.SOCK_RAW|syscall.SOCK_CLOEXEC, 16); err == nil {
			defer syscall.Close(fd)
			if syscall.Bind(fd, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK}) == nil {
				var req [28]byte
				var buf [16384]byte
				binary.LittleEndian.PutUint32(req[0:], 28)
				binary.LittleEndian.PutUint16(req[4:], nl80211ID)
				binary.LittleEndian.PutUint16(req[6:], 0x301) // NLM_F_REQUEST | NLM_F_DUMP
				req[16], req[17] = 17, 1                      // NL80211_CMD_GET_STATION, v1
				binary.LittleEndian.PutUint16(req[20:], 8)    // nlattr len
				binary.LittleEndian.PutUint16(req[22:], 3)    // NL80211_ATTR_IFINDEX
				for _, ifc := range ifaces {
					if !strings.HasPrefix(ifc.Name, "wlan") || ifc.Flags&net.FlagUp == 0 {
						continue
					}
					binary.LittleEndian.PutUint32(req[24:], uint32(ifc.Index))
					if syscall.Sendto(fd, req[:], 0, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK}) != nil {
						continue
					}
					for done := false; !done; {
						n, _, err := syscall.Recvfrom(fd, buf[:], 0)
						if err != nil || n < 16 {
							break
						}
						for p := buf[:n]; len(p) >= 16; {
							ml := int(binary.LittleEndian.Uint32(p))
							mt := binary.LittleEndian.Uint16(p[4:])
							if ml < 16 || ml > len(p) {
								done = true
								break
							}
							if mt == 3 || mt == 2 { // NLMSG_DONE | NLMSG_ERROR
								done = true
								break
							}
							if ml > 20 {
								var mac []byte
								var sig int64
								var tx, rx uint64
								nlAttr(p[20:ml], func(t uint16, v []byte) {
									if t == 6 && len(v) == 6 {
										mac = v
									} else if t == 21 {
										nlAttr(v, func(st uint16, sv []byte) {
											if st == 7 && len(sv) >= 1 {
												sig = int64(int8(sv[0]))
											} else if st == 8 {
												tx = nlRateMbps(sv)
											} else if st == 14 {
												rx = nlRateMbps(sv)
											}
										})
									}
								})
								if len(mac) == 6 {
									b = append(strconv.AppendQuote(b, net.HardwareAddr(mac).String()), ":["...)
									b = append(strconv.AppendInt(b, sig, 10), ',')
									b = append(strconv.AppendUint(b, tx, 10), ',')
									b = append(strconv.AppendUint(b, rx, 10), ',')
									b = append(strconv.AppendQuote(b, ifc.Name), "],"...)
								}
							}
							if ml = (ml + 3) &^ 3; ml > len(p) {
								break
							}
							p = p[ml:]
						}
					}
				}
			}
		}
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Write(append(bytes.TrimSuffix(b, []byte(",")), '}'))
}

func main() {
	signal.Ignore(syscall.SIGHUP) // Telnet 断开后继续跑

	var err error
	if fdbFd, err = syscall.Open("/dev/ioctl_dev", syscall.O_RDWR, 0); err != nil {
		log.Fatal(err)
	}
	if swFd, err = syscall.Open("/dev/switch_dev", syscall.O_RDONLY, 0); err != nil {
		log.Fatal(err)
	}
	copy(fdb[:], "traffic_by_dev")
	_, err = os.Stat("/sbin/wlanconfig")
	hasWlanCfg = err == nil
	if !hasWlanCfg {
		nl80211ID = nlResolve()
	}
	samplePorts(0)
	sampleDevs(0)
	go loadMeta()

	go func() {
		last := time.Now()
		slow := last
		for now := range time.Tick(time.Second) { // 端口 1 秒，设备 3 秒
			mu.Lock()
			samplePorts(8 / now.Sub(last).Seconds())
			wan[n&(ring-1)] = [2]uint64{ports[0][3], ports[0][2]}
			if n++; n%3 == 0 {
				sampleDevs(8 / now.Sub(slow).Seconds())
				slow = now
			}
			if n&(ring-1) == 0 {
				go loadMeta()
			}
			mu.Unlock()
			last = now
		}
	}()

	http.HandleFunc("/meta", func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		b := meta
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Write(b)
	})
	http.HandleFunc("/rssi", rssi)
	http.HandleFunc("/stats", stats)
	http.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) { w.Write(page) })
	log.Fatal(http.ListenAndServe(":18080", nil))
}
