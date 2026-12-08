plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val packageVersion = file("../../package.json")
    .takeIf { it.exists() }
    ?.readText()
    ?.let { Regex("\"version\"\\s*:\\s*\"([^\"]+)\"").find(it)?.groupValues?.get(1) }
    ?.takeIf { it.isNotBlank() }
    ?: "0.1.0"

val resolvedVersionName = System.getenv("SPARKLE_ANDROID_VERSION_NAME")
    ?.takeIf { it.isNotBlank() }
    ?: packageVersion

val resolvedVersionCode = System.getenv("SPARKLE_ANDROID_VERSION_CODE")
    ?.toIntOrNull()
    ?: Regex("^(\\d+)\\.(\\d+)\\.(\\d+)").find(resolvedVersionName)?.let { match ->
        val (major, minor, patch) = match.destructured
        major.toInt() * 1_000_000 + minor.toInt() * 1_000 + patch.toInt()
    }
    ?: 1

android {
    namespace = "app.sparkle.android"
    compileSdk = 35
    defaultConfig {
        applicationId = "app.sparkle.android"
        minSdk = 26
        targetSdk = 35
        versionCode = resolvedVersionCode
        versionName = resolvedVersionName
        ndk { abiFilters += (System.getenv("SPARKLE_ANDROID_ABIS") ?: "arm64-v8a").split(",") }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    buildFeatures { buildConfig = true }
    sourceSets["main"].assets.srcDir("../../out/android")
    sourceSets["main"].jniLibs.srcDir(layout.buildDirectory.dir("native"))
    val keystoreFile = System.getenv("ANDROID_KEYSTORE_PATH")
        ?.takeIf { it.isNotBlank() }
        ?.let { file(it) }
        ?.takeIf { it.exists() }
    val keystorePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")?.takeIf { it.isNotEmpty() }
    val keyAliasName = System.getenv("ANDROID_KEY_ALIAS")?.takeIf { it.isNotEmpty() }
    val keyPasswordValue = System.getenv("ANDROID_KEY_PASSWORD")?.takeIf { it.isNotEmpty() }
    val hasReleaseSigning =
        keystoreFile != null && keystorePassword != null && keyAliasName != null && keyPasswordValue != null
    if (hasReleaseSigning) {
        signingConfigs {
            create("release") {
                storeFile = keystoreFile
                storePassword = keystorePassword
                keyAlias = keyAliasName
                keyPassword = keyPasswordValue
            }
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = false
            if (hasReleaseSigning) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }
    packaging { jniLibs.useLegacyPackaging = true }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("androidx.work:work-runtime-ktx:2.10.1")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
}

tasks.named("preBuild") {
    doFirst {
        check(file("../../out/android/index.html").exists()) {
            "Missing renderer assets. Run pnpm build:android:web from the repository root."
        }
        check(layout.buildDirectory.file("native/arm64-v8a/libsparkle.so").get().asFile.exists()) {
            "Missing native core. Run pnpm build:android:native from the repository root."
        }
    }
}
