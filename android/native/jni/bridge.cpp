#include <jni.h>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include "bridge.h"
#include "libmihomo.h"

static JavaVM *vm = nullptr;
static jobject vpn = nullptr;
static std::mutex vpn_mutex;
class Environment {
public:
    JNIEnv *env = nullptr;
    bool attached = false;
    Environment() {
        if (vm->GetEnv(reinterpret_cast<void **>(&env), JNI_VERSION_1_6) == JNI_EDETACHED)
            attached = vm->AttachCurrentThread(&env, nullptr) == JNI_OK;
    }
    ~Environment() { if (attached) vm->DetachCurrentThread(); }
};
static jobject local_vpn(JNIEnv *env) {
    std::lock_guard<std::mutex> guard(vpn_mutex);
    return vpn ? env->NewLocalRef(vpn) : nullptr;
}
static int protect_socket(int fd) {
    Environment current;
    if (!current.env) return 0;
    auto env = current.env;
    auto service = local_vpn(env);
    if (!service) return 0;
    auto type = env->GetObjectClass(service);
    auto method = env->GetMethodID(type, "protectSocket", "(I)Z");
    bool ok = method && env->CallBooleanMethod(service, method, fd);
    if (env->ExceptionCheck()) { env->ExceptionClear(); ok = false; }
    env->DeleteLocalRef(type); env->DeleteLocalRef(service);
    return ok ? 1 : 0;
}
static char *resolve_process(int protocol, const char *source, const char *target) {
    Environment current;
    if (!current.env) return nullptr;
    auto env = current.env;
    auto service = local_vpn(env);
    if (!service) return nullptr;
    auto type = env->GetObjectClass(service);
    auto method = env->GetMethodID(type, "resolveProcess", "(ILjava/lang/String;Ljava/lang/String;)Ljava/lang/String;");
    auto src = env->NewStringUTF(source), dst = env->NewStringUTF(target);
    auto value = method ? static_cast<jstring>(env->CallObjectMethod(service, method, protocol, src, dst)) : nullptr;
    char *result = nullptr;
    if (env->ExceptionCheck()) env->ExceptionClear();
    else if (value) {
        const char *text = env->GetStringUTFChars(value, nullptr);
        result = strdup(text);
        env->ReleaseStringUTFChars(value, text);
    }
    if (value) env->DeleteLocalRef(value);
    env->DeleteLocalRef(src); env->DeleteLocalRef(dst);
    env->DeleteLocalRef(type); env->DeleteLocalRef(service);
    return result;
}
static jstring string_result(JNIEnv *env, char *value) {
    auto result = env->NewStringUTF(value ? value : "Native core returned no result");
    free(value);
    return result;
}
extern "C" JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM *java_vm, void *) {
    vm = java_vm;
    sparkle_set_callbacks(protect_socket, resolve_process);
    return JNI_VERSION_1_6;
}
extern "C" JNIEXPORT jstring JNICALL Java_app_sparkle_android_NativeCore_configure(JNIEnv *env, jobject, jstring home, jint port, jstring secret) {
    auto h = env->GetStringUTFChars(home, nullptr), s = env->GetStringUTFChars(secret, nullptr);
    char *result = SparkleConfigure(const_cast<char *>(h), port, const_cast<char *>(s));
    env->ReleaseStringUTFChars(home, h); env->ReleaseStringUTFChars(secret, s);
    return string_result(env, result);
}
extern "C" JNIEXPORT jstring JNICALL Java_app_sparkle_android_NativeCore_startTun(JNIEnv *env, jobject, jobject service, jint fd, jstring stack, jstring address, jstring dns, jint mtu) {
    { std::lock_guard<std::mutex> guard(vpn_mutex);
      if (vpn) env->DeleteGlobalRef(vpn);
      vpn = env->NewGlobalRef(service); }
    auto st = env->GetStringUTFChars(stack, nullptr), a = env->GetStringUTFChars(address, nullptr), d = env->GetStringUTFChars(dns, nullptr);
    char *result = SparkleStartTun(fd, const_cast<char *>(st), const_cast<char *>(a), const_cast<char *>(d), mtu);
    env->ReleaseStringUTFChars(stack, st); env->ReleaseStringUTFChars(address, a); env->ReleaseStringUTFChars(dns, d);
    return string_result(env, result);
}
extern "C" JNIEXPORT void JNICALL Java_app_sparkle_android_NativeCore_stopTun(JNIEnv *env, jobject) {
    SparkleStopTun();
    std::lock_guard<std::mutex> guard(vpn_mutex);
    if (vpn) env->DeleteGlobalRef(vpn);
    vpn = nullptr;
}
extern "C" JNIEXPORT void JNICALL Java_app_sparkle_android_NativeCore_resetNetwork(JNIEnv *, jobject) { SparkleResetNetwork(); }
extern "C" JNIEXPORT jstring JNICALL Java_app_sparkle_android_NativeCore_utility(JNIEnv *env, jobject, jstring request) {
    auto text = env->GetStringUTFChars(request, nullptr);
    char *result = SparkleUtility(const_cast<char *>(text));
    env->ReleaseStringUTFChars(request, text);
    return string_result(env, result);
}
