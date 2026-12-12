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
        include_anchor + "\n#include <cstdint>\n#include <sys/sysinfo.h>",
        1,
    )

    helper = r'''
// FCL Renderer X adaptive cache profile.
// Cache translated desktop GLSL to reduce repeat translation work while keeping
// the budget proportional to physical RAM on lower-memory Android devices.
static size_t fclrx_auto_glsl_cache_size() {
    struct sysinfo memory_info = {};
    if (sysinfo(&memory_info) != 0 || memory_info.totalram == 0) {
        return 32u * 1024u * 1024u;
    }

    const uint64_t total_bytes =
        static_cast<uint64_t>(memory_info.totalram) *
        static_cast<uint64_t>(memory_info.mem_unit);
    constexpr uint64_t GiB = 1024ull * 1024ull * 1024ull;

    if (total_bytes <= 4ull * GiB) return 16u * 1024u * 1024u;
    if (total_bytes <= 6ull * GiB) return 24u * 1024u * 1024u;
    if (total_bytes <= 8ull * GiB) return 32u * 1024u * 1024u;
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
        LOG_V("[FCL Renderer X] Adaptive GLSL translation cache: %zu MB",
              maxGlslCacheSize / (1024u * 1024u))
    }
"""
    source = source.replace(cache_anchor, cache_patch, 1)

settings_path.write_text(source, encoding="utf-8")
print("FCL Renderer X native profile patch applied.")
