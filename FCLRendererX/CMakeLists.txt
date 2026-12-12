cmake_minimum_required(VERSION 3.22.1)
project(fclrendererx LANGUAGES C CXX)

set(CMAKE_POSITION_INDEPENDENT_CODE ON)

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
    if (ANDROID)
        # Debug CI builds must not benchmark an unoptimized native renderer.
        target_compile_options(fclrendererx PRIVATE "$<$<CONFIG:Debug>:-O2>")
    endif()
elseif (TARGET mobileglues)
    target_include_directories(mobileglues PRIVATE
        "${CMAKE_CURRENT_SOURCE_DIR}/MobileGlues/MobileGlues-cpp/include"
    )
    set_target_properties(mobileglues PROPERTIES OUTPUT_NAME "fclrendererx")
    if (ANDROID)
        target_compile_options(mobileglues PRIVATE "$<$<CONFIG:Debug>:-O2>")
    endif()
else()
    message(FATAL_ERROR "The FCL Renderer X native target was not created by the pinned source tree.")
endif()
