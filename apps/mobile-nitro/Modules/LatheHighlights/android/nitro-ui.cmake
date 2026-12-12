set(LatheH_LEXER "${CMAKE_CURRENT_LIST_DIR}/../lexer")

add_library(LatheHighlightsLexer STATIC
  "${LatheH_LEXER}/lathe_highlights.c"
  "${LatheH_LEXER}/Vendor/highlights/highlights.c"
  "${LatheH_LEXER}/Vendor/wasm2c/wasm-rt-impl.c"
  "${LatheH_LEXER}/Vendor/wasm2c/wasm-rt-mem-impl.c"
)

set_target_properties(LatheHighlightsLexer PROPERTIES
  C_STANDARD 99
  C_EXTENSIONS ON
)

target_include_directories(LatheHighlightsLexer
  PUBLIC "${LatheH_LEXER}/include"
  PRIVATE
    "${LatheH_LEXER}"
    "${LatheH_LEXER}/Vendor"
    "${LatheH_LEXER}/Vendor/highlights"
    "${LatheH_LEXER}/Vendor/wasm2c"
)

# Plain malloc memory with explicit bounds checks: no guard-page signal handlers competing with ART.
target_compile_definitions(LatheHighlightsLexer PRIVATE
  WASM_RT_USE_MMAP=0
  WASM_RT_MEMCHECK_BOUNDS_CHECK=1
  WASM_RT_SKIP_SIGNAL_RECOVERY=1
)

# Generated lexers are several times slower unoptimized, so Debug builds use -O2 too.
target_compile_options(LatheHighlightsLexer PRIVATE -O2)

target_link_libraries(LatheHighlights LatheHighlightsLexer)
