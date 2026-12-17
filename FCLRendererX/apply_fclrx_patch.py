#!/usr/bin/env python3
"""Apply the reproducible FCL Renderer X adaptation to its pinned native source."""

from pathlib import Path

root = Path(__file__).resolve().parent
settings_path = root / "MobileGlues" / "MobileGlues-cpp" / "config" / "settings.cpp"
if not settings_path.is_file():
    raise SystemExit(f"Missing pinned native source: {settings_path}")

source = settings_path.read_text(encoding="utf-8")

include_anchor = '#include "../gl/getter.h"'
helper_anchor = "static void parse_multidraw_orders();"
cache_anchor = """    size_t maxGlslCacheSize = 0;
    if (config_get_int("maxGlslCacheSize") > 0) {
        maxGlslCacheSize = success ? config_get_int("maxGlslCacheSize") * 1024 * 1024 : 0;
    }
"""

if "FCL Renderer X adaptive cache profile" not in source:
    if include_anchor not in source:
        raise SystemExit("Could not find the expected settings.cpp include anchor.")
    source = source.replace(
        include_anchor,
        include_anchor + "\n#include <cerrno>\n#include <cstdint>\n#include <cstdlib>\n#include <fstream>\n#include <string>\n#include <sys/sysinfo.h>",
        1,
    )

    helper = r'''
// FCL Renderer X adaptive cache profile.
// Use the process-visible memory ceiling when Android exposes a cgroup limit;
// physical RAM alone can overstate the memory budget in constrained runtimes.
static uint64_t fclrx_read_memory_limit(const std::string& path) {
    std::ifstream file(path);
    std::string value;
    if (!(file >> value) || value == "max") return 0;

    char* end = nullptr;
    errno = 0;
    const unsigned long long parsed = std::strtoull(value.c_str(), &end, 10);
    // cgroup v1 uses a very large sentinel when no practical limit is set.
    if (errno != 0 || end == value.c_str() || *end != '\0' || parsed == 0 || parsed >= (1ull << 60)) {
        return 0;
    }
    return static_cast<uint64_t>(parsed);
}

static uint64_t fclrx_cgroup_memory_limit() {
    std::ifstream cgroup("/proc/self/cgroup");
    std::string line;
    while (std::getline(cgroup, line)) {
        const size_t first = line.find(':');
        const size_t second = first == std::string::npos ? std::string::npos : line.find(':', first + 1);
        if (first == std::string::npos || second == std::string::npos) continue;

        const std::string controllers = line.substr(first + 1, second - first - 1);
        const std::string group_path = line.substr(second + 1);
        const std::string relative = group_path == "/" ? "" : group_path;

        if (controllers.empty()) {
            const uint64_t limit = fclrx_read_memory_limit("/sys/fs/cgroup" + relative + "/memory.max");
            if (limit > 0) return limit;
        } else if (controllers.find("memory") != std::string::npos) {
            uint64_t limit = fclrx_read_memory_limit("/dev/memcg" + relative + "/memory.limit_in_bytes");
            if (limit == 0) {
                limit = fclrx_read_memory_limit("/sys/fs/cgroup/memory" + relative + "/memory.limit_in_bytes");
            }
            if (limit == 0) {
                limit = fclrx_read_memory_limit("/sys/fs/cgroup" + relative + "/memory.limit_in_bytes");
            }
            if (limit > 0) return limit;
        }
    }

    // Common Android/Linux mount locations for the root cgroup.
    const char* fallbacks[] = {
        "/sys/fs/cgroup/memory.max",
        "/sys/fs/cgroup/memory/memory.limit_in_bytes",
        "/sys/fs/cgroup/memory.limit_in_bytes",
        "/dev/memcg/memory.limit_in_bytes"
    };
    for (const char* path : fallbacks) {
        const uint64_t limit = fclrx_read_memory_limit(path);
        if (limit > 0) return limit;
    }
    return 0;
}

static size_t fclrx_auto_glsl_cache_size() {
    struct sysinfo memory_info = {};
    uint64_t effective_bytes = 0;
    if (sysinfo(&memory_info) == 0 && memory_info.totalram > 0) {
        effective_bytes = static_cast<uint64_t>(memory_info.totalram) *
                static_cast<uint64_t>(memory_info.mem_unit);
    }

    const uint64_t cgroup_limit = fclrx_cgroup_memory_limit();
    if (cgroup_limit > 0 && (effective_bytes == 0 || cgroup_limit < effective_bytes)) {
        effective_bytes = cgroup_limit;
    }
    if (effective_bytes == 0) {
        return 32u * 1024u * 1024u;
    }

    constexpr uint64_t GiB = 1024ull * 1024ull * 1024ull;
    if (effective_bytes <= 4ull * GiB) return 16u * 1024u * 1024u;
    if (effective_bytes <= 6ull * GiB) return 24u * 1024u * 1024u;
    if (effective_bytes <= 8ull * GiB) return 32u * 1024u * 1024u;
    return 48u * 1024u * 1024u;
}
'''
    if helper_anchor not in source:
        raise SystemExit("Could not find the expected settings.cpp helper anchor.")
    source = source.replace(helper_anchor, helper_anchor + "\n" + helper, 1)

if "FCL Renderer X default adaptive cache profile" not in source:
    if cache_anchor not in source:
        raise SystemExit("Could not find the expected GLSL cache configuration block.")
    cache_patch = cache_anchor + """
    // FCL Renderer X default adaptive cache profile.
    // A positive cache size supplied in config.json remains authoritative.
    if (maxGlslCacheSize == 0) {
        maxGlslCacheSize = fclrx_auto_glsl_cache_size();
        LOG_V("[FCL Renderer X] Adaptive GLSL translation cache: %zu MB (process-aware memory budget)",
              maxGlslCacheSize / (1024u * 1024u))
    }
"""
    source = source.replace(cache_anchor, cache_patch, 1)

settings_path.write_text(source, encoding="utf-8")
print("FCL Renderer X native profile patch applied.")
