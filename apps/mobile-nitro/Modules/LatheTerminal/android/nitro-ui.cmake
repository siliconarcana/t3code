set(LATHE_REPO_ROOT "${CMAKE_CURRENT_LIST_DIR}/../../../../..")
set(LATHE_GHOSTTY_JNILIBS "${LATHE_REPO_ROOT}/apps/mobile/modules/lathe-terminal/android/src/main/jniLibs")

add_library(lathe-ghostty-vt SHARED IMPORTED)
set_target_properties(
  lathe-ghostty-vt
  PROPERTIES IMPORTED_LOCATION "${LATHE_GHOSTTY_JNILIBS}/${ANDROID_ABI}/libghostty-vt.so"
)

target_include_directories(
  LatheTerminal
  PRIVATE "${LATHE_REPO_ROOT}/native/libghostty-vt/include"
)

target_link_libraries(LatheTerminal lathe-ghostty-vt log)

# LatheTerminal is linked into NitroUIRuntime as a STATIC archive without --whole-archive,
# so lld drops LatheTerminalJni.cpp.o because its Java_* JNI exports are only resolved via dlsym.
target_sources(
  NitroUIRuntime
  PRIVATE "${CMAKE_CURRENT_LIST_DIR}/src/main/cpp/LatheTerminalJni.cpp"
)
target_include_directories(
  NitroUIRuntime
  PRIVATE "${LATHE_REPO_ROOT}/native/libghostty-vt/include"
)
target_link_libraries(NitroUIRuntime PRIVATE lathe-ghostty-vt log)
