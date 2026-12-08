package main

/*
#include <stdlib.h>
*/
import "C"

import (
    "bytes"
    "context"
    "crypto/rand"
    "encoding/json"
    "errors"
    "io"
    "net"
    "os"
    "path/filepath"
    "runtime"
    "runtime/debug"
    "runtime/metrics"
    "strings"
    "sync"
    "syscall"
    "time"

    "github.com/metacubex/mihomo/component/dialer"
    "github.com/metacubex/mihomo/component/ca"
    "github.com/metacubex/mihomo/component/updater"
    "github.com/metacubex/mihomo/component/resolver"
    MC "github.com/metacubex/mihomo/constant"
    P "github.com/metacubex/mihomo/constant/provider"
    "github.com/metacubex/mihomo/log"
    "github.com/metacubex/mihomo/rules/provider"
    "github.com/metacubex/mihomo/tunnel"
    "github.com/metacubex/mihomo/tunnel/statistic"
    "golang.org/x/net/icmp"
    "golang.org/x/net/ipv4"
    "golang.org/x/net/ipv6"
)

var logOptions struct {
    sync.Mutex
    path string
    enabled bool
    days, size int
}
var utilitiesOnce sync.Once
var controllerAddress string

func startUtilities() {
    utilitiesOnce.Do(func() {
        subscription := log.Subscribe()
        go func() {
            for event := range subscription {
                logOptions.Lock()
                if logOptions.enabled && event.LogLevel >= log.Level() {
                    _ = os.MkdirAll(logOptions.path, 0700)
                    today := time.Now().Format("2006-01-02")
                    path := filepath.Join(logOptions.path, today+".log")
                    if info, err := os.Stat(path); err == nil && info.Size() >= int64(logOptions.size)*1024*1024 {
                        _ = os.Remove(path+".1")
                        _ = os.Rename(path, path+".1")
                    }
                    if file, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600); err == nil {
                        _, _ = io.WriteString(file, time.Now().Format(time.RFC3339)+" ["+event.Type()+"] "+event.Payload+"\n")
                        _ = file.Close()
                    }
                    entries, _ := os.ReadDir(logOptions.path)
                    for _, entry := range entries {
                        if !strings.HasSuffix(entry.Name(), ".log") && !strings.HasSuffix(entry.Name(), ".log.1") { continue }
                        if info, err := entry.Info(); err == nil && time.Since(info.ModTime()) > time.Duration(logOptions.days)*24*time.Hour {
                            _ = os.Remove(filepath.Join(logOptions.path, entry.Name()))
                        }
                    }
                }
                logOptions.Unlock()
            }
        }()
        go func() {
            var last time.Time
            ticker := time.NewTicker(time.Minute)
            defer ticker.Stop()
            for range ticker.C {
                if updater.GeoAutoUpdate() && time.Since(last) >= time.Duration(max(1, updater.GeoUpdateInterval()))*time.Hour {
                    last = time.Now()
                    if err := updater.UpdateGeoDatabases(); err != nil { log.Warnln("[GEO] update failed: %s", err) }
                }
            }
        }()
    })
}

func utility(input []byte) (any, error) {
    var request struct {
        Method string `json:"method"`
        Path string `json:"path"`
        Host string `json:"host"`
        Port int `json:"port"`
        Timeout int `json:"timeout"`
        Enabled bool `json:"enabled"`
        Days int `json:"days"`
        Size int `json:"size"`
        Address string `json:"address"`
        DisableSystemCA bool `json:"disableSystemCA"`
        DisableEmbedCA bool `json:"disableEmbedCA"`
        Text string `json:"text"`
        Rules map[int]bool `json:"rules"`
    }
    if err := json.Unmarshal(input, &request); err != nil { return nil, err }
    switch request.Method {
    case "ping":
        ctx, cancel := context.WithTimeout(context.Background(), time.Duration(max(100, min(60000, request.Timeout)))*time.Millisecond)
        defer cancel()
        address, err := resolver.ResolveIP(ctx, request.Host)
        if err != nil { return 0, nil }
        family, protocol := syscall.AF_INET, syscall.IPPROTO_ICMP
        var echoType icmp.Type = ipv4.ICMPTypeEcho
        var replyType icmp.Type = ipv4.ICMPTypeEchoReply
        if address.Is6() { family, protocol, echoType, replyType = syscall.AF_INET6, syscall.IPPROTO_ICMPV6, ipv6.ICMPTypeEchoRequest, ipv6.ICMPTypeEchoReply }
        fd, err := syscall.Socket(family, syscall.SOCK_DGRAM, protocol)
        if err != nil { return nil, errors.New("此设备不允许应用创建非 Root ICMP Ping socket") }
        file := os.NewFile(uintptr(fd), "icmp")
        connection, err := net.FilePacketConn(file)
        _ = file.Close()
        if err != nil { return nil, err }
        defer connection.Close()
        raw, err := connection.(syscall.Conn).SyscallConn()
        if err != nil { return nil, err }
        if err := dialer.DefaultSocketHook("udp", address.String(), raw); err != nil { return nil, err }
        deadline, _ := ctx.Deadline()
        _ = connection.SetDeadline(deadline)
        nonce := make([]byte, 16)
        if _, err := rand.Read(nonce); err != nil { return nil, err }
        message, err := (&icmp.Message{Type: echoType, Code: 0, Body: &icmp.Echo{ID: os.Getpid() & 0xffff, Seq: 1, Data: nonce}}).Marshal(nil)
        if err != nil { return nil, err }
        started := time.Now()
        if _, err := connection.WriteTo(message, &net.UDPAddr{IP: net.IP(address.AsSlice())}); err != nil { return 0, nil }
        buffer := make([]byte, 1500)
        for {
            count, _, err := connection.ReadFrom(buffer)
            if err != nil { return 0, nil }
            reply, err := icmp.ParseMessage(protocol, buffer[:count])
            if err != nil || reply.Type != replyType { continue }
            echo, ok := reply.Body.(*icmp.Echo)
            if ok && bytes.Equal(echo.Data, nonce) { return max(1, time.Since(started).Milliseconds()), nil }
        }
    case "controller":
        coreLock.Lock()
        controllerAddress = request.Address
        coreLock.Unlock()
        return nil, nil
    case "environment":
        ca.DisableSystemCa, ca.DisableEmbedCa = request.DisableSystemCA, request.DisableEmbedCA
        ca.ResetCertificate()
        return nil, nil
    case "tcping":
        if request.Port < 1 || request.Port > 65535 { return nil, errors.New("节点没有可用于 TCPing 的端口") }
        ctx, cancel := context.WithTimeout(context.Background(), time.Duration(max(100, min(60000, request.Timeout)))*time.Millisecond)
        defer cancel()
        started := time.Now()
        conn, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort(request.Host, jsonNumber(request.Port)))
        if err != nil { return 0, nil }
        _ = conn.Close()
        return max(1, time.Since(started).Milliseconds()), nil
    case "mrs":
        data, err := os.ReadFile(request.Path)
        if err != nil { return nil, err }
        for _, behavior := range []P.RuleBehavior{P.Domain, P.IPCIDR} {
            var output bytes.Buffer
            if err := provider.ConvertToMrs(data, behavior, P.MrsRule, &output); err == nil {
                if output.Len() > 16*1024*1024 { return nil, errors.New("MRS 预览超过 16 MB") }
                return output.String(), nil
            }
        }
        return nil, errors.New("无法解析 MRS 文件")
    case "write-file":
        existing, _ := os.ReadFile(request.Path)
        content := []byte(request.Text)
        for _, behavior := range []P.RuleBehavior{P.Domain, P.IPCIDR} {
            if provider.ConvertToMrs(existing, behavior, P.MrsRule, io.Discard) == nil {
                var output bytes.Buffer
                if err := provider.ConvertToMrs(content, behavior, P.TextRule, &output); err != nil { return nil, err }
                content = output.Bytes()
                break
            }
        }
        if err := os.MkdirAll(filepath.Dir(request.Path), 0700); err != nil { return nil, err }
        return nil, os.WriteFile(request.Path, content, 0600)
    case "logs":
        logOptions.Lock()
        logOptions.path, logOptions.enabled = request.Path, request.Enabled
        logOptions.days, logOptions.size = max(1, min(365, request.Days)), max(1, min(100, request.Size))
        logOptions.Unlock()
        startUtilities()
        return nil, nil
    case "upgrade-geo":
        err := updater.UpdateGeoDatabases()
        if err == nil {
            go func() {
                runtime.GC()
                debug.FreeOSMemory()
            }()
        }
        return nil, err
    case "disable-rules":
        rules := tunnel.Rules()
        for index, disabled := range request.Rules {
            if index < 0 || index >= len(rules) {
                continue
            }
            if ruleWrapper, ok := rules[index].(MC.RuleWrapper); ok {
                ruleWrapper.SetDisabled(disabled)
            }
        }
        return nil, nil
    case "memory":
        samples := []metrics.Sample{
            {Name: "/memory/classes/total:bytes"},
            {Name: "/memory/classes/heap/released:bytes"},
        }
        metrics.Read(samples)
        var total, released uint64
        if samples[0].Value.Kind() == metrics.KindUint64 {
            total = samples[0].Value.Uint64()
        }
        if samples[1].Value.Kind() == metrics.KindUint64 {
            released = samples[1].Value.Uint64()
        }
        var inuse uint64
        if total > released {
            inuse = total - released
        }
        return map[string]uint64{"inuse": inuse, "oslimit": 0}, nil
    case "traffic":
        up, down := statistic.DefaultManager.Now()
        upTotal, downTotal := statistic.DefaultManager.Total()
        return map[string]int64{
            "up":        up,
            "down":      down,
            "upTotal":   upTotal,
            "downTotal": downTotal,
        }, nil
    }
    return nil, errors.New("未知的内核工具调用")
}

func jsonNumber(value int) string { data, _ := json.Marshal(value); return string(data) }

//export SparkleUtility
func SparkleUtility(input *C.char) *C.char {
    value, err := utility([]byte(C.GoString(input)))
    result := map[string]any{"result": value}
    if err != nil { result = map[string]any{"error": err.Error()} }
    data, _ := json.Marshal(result)
    return C.CString(string(data))
}
