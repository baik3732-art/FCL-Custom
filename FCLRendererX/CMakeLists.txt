cmake_minimum_required(VERSION 3.22.1)
project(fclrendererx LANGUAGES C CXX)

set(CMAKE_POSITION_INDEPENDENT_CODE ON)

# GitHub/device test APKs use the custom "fordebug" Android build type, which
# Gradle maps to CMake Debug. Upstream MobileGlues disables its optimized flags
# for Debug; use -O2 here so test-package FPS is not measured with native -O0.
# The default -g/debug symbols remain enabled, and Release builds are unchanged.
if (ANDROID AND CMAKE_BUILD_TYPE STREQUAL "Debug")
    set(CMAKE_C_FLAGS_DEBUG "${CMAKE_C_FLAGS_DEBUG} -O2" CACHE STRING "FCL Renderer X debug C flags" FORCE)
    set(CMAKE_CXX_FLAGS_DEBUG "${CMAKE_CXX_FLAGS_DEBUG} -O2" CACHE STRING "FCL Renderer X debug C++ flags" FORCE)
    message(STATUS "FCL Renderer X: Android Debug native build uses -O2 with debug symbols.")
endif()

if (NOT EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/MobileGlues/MobileGlues-cpp/CMakeLists.txt")
    message(FATAL_ERROR "FCL Renderer X source is missing. The build workflow must checkout the pinned MobileGlues source first.")
endif()

# Build the complete desktop-OpenGL-to-GLES translation backend from the pinned
# FCL-maintained source tree. CMAKE_PROJECT_NAME names the library target here.
add_subdirectory(MobileGlues/MobileGlues-cpp)

# The upstream CMakeLists uses CMAKE_SOURCE_DIR/include. When nested inside this
# wrapper, CMAKE_SOURCE_DIR points at FCLRendererX rather than MobileGlues-cpp.
# Add the upstream public headers explicitly so MG/*, GL/* and KHR/* resolve.
if (TARGET fclrendererx)
    target_include_directories(fclrendererx PRIVATE
        "${CMAKE_CURRENT_SOURCE_DIR}/MobileGlues/MobileGlues-cpp/include"
    )
    set_target_properties(fclrendererx PROPERTIES OUTPUT_NAME "fclrendererx")
elseif (TARGET mobileglues)
    target_include_directories(mobileglues PRIVATE
        "${CMAKE_CURRENT_SOURCE_DIR}/MobileGlues/MobileGlues-cpp/include"
    )
    set_target_properties(mobileglues PROPERTIES OUTPUT_NAME "fclrendererx")
else()
    message(FATAL_ERROR "The FCL Renderer X native target was not created by the pinned source tree.")
endif()
