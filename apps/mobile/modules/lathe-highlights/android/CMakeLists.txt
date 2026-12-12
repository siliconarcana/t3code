cmake_minimum_required(VERSION 3.22.1)

project(lathehighlights LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(LATHE_HIGHLIGHTS_ROOT "${CMAKE_SOURCE_DIR}/..")

add_library(
  lathehighlights SHARED
  src/main/cpp/cpp-adapter.cpp
  "${LATHE_HIGHLIGHTS_ROOT}/cpp/HybridLatheHighlights.cpp"
  "${LATHE_HIGHLIGHTS_ROOT}/cpp/Utf16ToUtf8.cpp"
  "${LATHE_HIGHLIGHTS_ROOT}/cpp/lathe_highlights.c"
  "${LATHE_HIGHLIGHTS_ROOT}/Vendor/highlights/highlights.c"
  "${LATHE_HIGHLIGHTS_ROOT}/Vendor/wasm2c/wasm-rt-impl.c"
  "${LATHE_HIGHLIGHTS_ROOT}/Vendor/wasm2c/wasm-rt-mem-impl.c"
)

include(${CMAKE_SOURCE_DIR}/../nitrogen/generated/android/lathehighlights+autolinking.cmake)

target_include_directories(
  lathehighlights
  PRIVATE "${LATHE_HIGHLIGHTS_ROOT}/cpp" "${LATHE_HIGHLIGHTS_ROOT}/Vendor"
          "${LATHE_HIGHLIGHTS_ROOT}/Vendor/highlights" "${LATHE_HIGHLIGHTS_ROOT}/Vendor/wasm2c"
)

# Plain malloc memory with explicit bounds checks: no guard-page signal
# handlers competing with ART's.
target_compile_definitions(
  lathehighlights PRIVATE WASM_RT_USE_MMAP=0 WASM_RT_MEMCHECK_BOUNDS_CHECK=1
                       WASM_RT_SKIP_SIGNAL_RECOVERY=1
)

# The lexers are generated code; keep them fast in debug builds too.
target_compile_options(lathehighlights PRIVATE -O2)

target_link_options(
  lathehighlights PRIVATE "-Wl,-z,common-page-size=16384" "-Wl,-z,max-page-size=16384"
)
