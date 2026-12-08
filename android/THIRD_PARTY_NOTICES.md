# Third-party code

Sparkle is distributed under the GNU General Public License version 3. See the repository's [LICENSE](../LICENSE).

The Android VPN and native interface implementation adapts the following GPL-3.0 projects. Copyright remains with the respective upstream authors and contributors.

- [MetaCubeX/ClashMetaForAndroid](https://github.com/MetaCubeX/ClashMetaForAndroid): `TunService.kt`, `TunModule.kt`, `core/src/main/golang/native/tun/tun.go`, and the socket protection / package resolver design in `native/delegate/init.go`.
- [concord-net/FlClash](https://github.com/concord-net/FlClash): detached descriptor ownership, duplication and cleanup in `core/tun/tun.go`; Kotlin VPN lifecycle and network observation design.
- [MetaCubeX/mihomo v1.19.34](https://github.com/MetaCubeX/mihomo/tree/v1.19.34): the GPL-3.0 proxy engine, linked into `libmihomo.so`. Its exact Go dependencies and integrity hashes are recorded in `native/go.mod` and `native/go.sum`.

The native library is built from source in this repository; no third-party prebuilt AAR is used. The Gradle wrapper is from Gradle 8.11.1 and is licensed under Apache-2.0.

When distributing a modified APK, retain these notices and provide the corresponding source, including the native wrapper, build scripts and the pinned Mihomo source/dependencies, as required by their licenses.
