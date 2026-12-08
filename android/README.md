# Sparkle Android

Android 8.0+ / ARM64 调试版。沿用现有 React 页面，新增 WebView 宿主、IPC 兼容层和原生 `VpnService`。Mihomo v1.19.34 从源码编译，控制接口仅绑定带随机密钥的本机地址。

## 构建

需要 Node/pnpm、JDK 17+、Go 1.26+、Android SDK Platform 35、Build Tools 35、NDK 26+。SDK 可由 Gradle 在已接受许可的 SDK 目录中安装缺少的组件。

```powershell
$env:ANDROID_HOME = 'D:\Android\SDK'
pnpm install --ignore-scripts
pnpm build:android
```

APK：`android/app/build/outputs/apk/debug/app-debug.apk`。

可以分别运行 `pnpm build:android:web`、`pnpm build:android:native`，再执行 `node scripts/build-android.mjs`。原生编译默认仅生成 ARM64；需要其他架构时设置 `$env:SPARKLE_ANDROID_ABIS='arm64-v8a,armeabi-v7a,x86_64'`。

构建脚本优先使用工作区 `.android-tools/go` 和 `.android-tools/jdk`（如果存在），否则使用 PATH 中的 Go 和 `JAVA_HOME`。Go/Gradle 缓存保存在工作区 `.android-tools` 中。SDK 路径也可配置在忽略提交的 `android/local.properties`。

## 已接入

- YAML 订阅下载、本地文件导入、编辑与切换。
- 前置代理、落地代理、交互式规则编辑及 YAML/JS 覆写；复用现有配置算法。JS 在可终止的 Web Worker 中执行，网络请求通过原生桥转发。
- VPN 授权、启停、IPv4/IPv6、MTU、system/mixed/gvisor 协议栈。
- 节点选择、URL 测速、DNS、嗅探、连接、日志、规则/代理提供者的控制接口。
- 原生前台服务维持连接；Activity/WebView 销毁不主动关闭 VPN。

Android 创建 VPN 接口并提供 fd；Mihomo 以 `with_gvisor,cmfa` 标记编译，不读取需要 Root 的系统包清单，不执行桌面的 auto-route、提权或防火墙操作。自身应用从 VPN 路由中排除，同时提供 socket protect 回调；订阅需要代理下载时使用显式本机 HTTP 代理。

## 首版范围与验证

桌面托盘、桌面服务安装、系统代理、网关入口由移动端导航替代。尚未接入本地 Sub-Store、WebDAV/备份、后台定时订阅更新、age 加密订阅、ICMP/TCPing/娱乐测速，以及应用包名图标展示；未接入的调用会明确报错。编辑器保留 Monaco，首版包体尚未针对移动端精简。

静态检查：`pnpm typecheck:android`、`pnpm typecheck`、`pnpm test`。APK 构建通过不代表 VPN 已在设备上验证。

真机验证顺序：导入有效订阅 → 授予 VPN 权限并连接 → 验证 TCP/UDP/DNS → 切换节点与配置 → 验证前置/落地代理与规则编辑 → 切后台、锁屏、切换 Wi-Fi/蜂窝网络 → 在系统中撤销 VPN 并确认界面状态。

源码来源与许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
