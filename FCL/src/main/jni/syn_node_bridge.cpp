#include <jni.h>
#include <cstdlib>
#include <string>
#include <sys/stat.h>

namespace node {
int Start(int argc, char* argv[]);
}

namespace {
std::string fromJavaString(JNIEnv* env, jstring value) {
    if (value == nullptr) return {};
    const char* chars = env->GetStringUTFChars(value, nullptr);
    if (chars == nullptr) return {};
    std::string result(chars);
    env->ReleaseStringUTFChars(value, chars);
    return result;
}

class ScopedEnvironment {
public:
    ScopedEnvironment(const char* name, const std::string& value) : name_(name) {
        const char* oldValue = std::getenv(name);
        hadOldValue_ = oldValue != nullptr;
        if (hadOldValue_) oldValue_ = oldValue;
        setenv(name, value.c_str(), 1);
    }
    ~ScopedEnvironment() {
        if (hadOldValue_) setenv(name_.c_str(), oldValue_.c_str(), 1);
        else unsetenv(name_.c_str());
    }
private:
    std::string name_;
    std::string oldValue_;
    bool hadOldValue_ = false;
};
}

extern "C" JNIEXPORT jint JNICALL
Java_com_tungsten_fcl_activity_SynNodeRuntimeBridge_nativeStartNode(
        JNIEnv* env, jobject,
        jstring scriptPathValue, jstring socketPathValue, jstring tokenValue,
        jstring homeValue, jstring tmpDirValue, jstring compileCacheValue,
        jint maxHeapMegabytes) {
    const std::string scriptPath = fromJavaString(env, scriptPathValue);
    const std::string socketPath = fromJavaString(env, socketPathValue);
    const std::string token = fromJavaString(env, tokenValue);
    const std::string home = fromJavaString(env, homeValue);
    const std::string tmpDir = fromJavaString(env, tmpDirValue);
    const std::string compileCache = fromJavaString(env, compileCacheValue);

    if (scriptPath.empty() || socketPath.empty() || token.size() < 32 ||
        home.empty() || tmpDir.empty() || compileCache.empty()) return -1001;

    mkdir(home.c_str(), 0700);
    mkdir(tmpDir.c_str(), 0700);
    mkdir(compileCache.c_str(), 0700);
    umask(0077);

    const int boundedHeap = maxHeapMegabytes < 192 ? 192 :
        (maxHeapMegabytes > 768 ? 768 : maxHeapMegabytes);
    const std::string nodeOptions = "--max-old-space-size=" + std::to_string(boundedHeap);

    // Node Mobile has no usable /tmp on Android. All writable paths remain app-private.
    // Restore process-wide environment variables after the embedded event loop drains.
    ScopedEnvironment envHome("HOME", home);
    ScopedEnvironment envTmp("TMPDIR", tmpDir);
    ScopedEnvironment envCache("NODE_COMPILE_CACHE", compileCache);
    ScopedEnvironment envCachePortable("NODE_COMPILE_CACHE_PORTABLE", "1");
    ScopedEnvironment envOptions("NODE_OPTIONS", nodeOptions);
    ScopedEnvironment envThreadPool("UV_THREADPOOL_SIZE", "2");
    ScopedEnvironment envColor("NO_COLOR", "1");

    char executable[] = "node";
    char socketFlag[] = "--socket";
    char tokenFlag[] = "--token";
    char* argv[] = {
        executable,
        const_cast<char*>(scriptPath.c_str()),
        socketFlag,
        const_cast<char*>(socketPath.c_str()),
        tokenFlag,
        const_cast<char*>(token.c_str())
    };

    // Run on the dedicated Java worker thread. No child process and no process.exit().
    return node::Start(static_cast<int>(sizeof(argv) / sizeof(argv[0])), argv);
}
