---
name: reverse-engineering
description: "Reverse engineer binaries, apps, protocols and file formats — static + dynamic analysis, unpacking, and rebuilding behavior. Use when asked what a program does, to recover a key/algorithm, or to patch/bypass a check."
---

# Reverse engineering

Goal: explain and reproduce behavior from the artifact. Every claim must be backed by an offset, a function name, a trace or a run.

## 1. Triage before disassembly

```bash
file target ; ls -lh target
strings -a -n 6 target | head -50
readelf -hW target ; readelf -lW target | head -30   # ELF
otool -L target                                     # macOS
objdump -d target | wc -l
```

Answer: platform, arch, stripped?, dynamically linked?, packed? (high entropy sections, UPX magic `UPX!` → `upx -d`), language (Go: `go version -m`, Rust: panic strings, Electron: `resources/app.asar`).

## 2. Map the surface

- Entry points: `main`, export table, `DllMain`, JS/Electron main process, HTTP handlers, syscall trace.
- Interesting strings → cross-reference them to the code that uses them (xref in radare2/Ghidra), that is usually the check you must understand.
- Build a small map: function → role → evidence. Keep it in `notes.md`.

## 3. Static analysis that pays off

```bash
r2 -A ./target -q -c 'afl'      # list functions
r2 -A ./target -q -c 'pdf @ main'
ghidra                                   # GUI, or analyzeHeadless for scripted decompile
objdump -d --demangle ./target > dis.txt
nm -C ./target | head                   # symbols if not stripped
```

For scripts/bytecode: `python -m dis`, `node --print`, `unzip app.asar`, `/jadx` for APK.

## 4. Dynamic analysis

```bash
gdb -q ./target -ex 'set pagination off' -ex 'start' -ex 'ni' -ex 'info registers'
ltrace -f ./target ; strace -f ./target   # Linux
sudo dtruss ./target                      # macOS (SIP off)
```

Set breakpoints on the comparison you found (`b *0x401234`, `b strcmp`), feed inputs, and watch which branch the check takes. For memory corruption work, note offsets from the crash pattern.

## 5. Protocol / file format work

Capture a sample, vary one field at a time, and diff the parsed structure. Prefer writing a Python parser/producer (`construct`, `scapy`, `pyelftools`) over manual poking; replay captured messages to confirm.

## 6. Report

Deliver: what it does, where the decision lives (file + address/symbol), the recovered algorithm/key, and a runnable script that reproduces or bypasses it. Note unresolved parts explicitly. Long decompiles/scans run as background jobs (`bash { background: true }` + `jobs`).
