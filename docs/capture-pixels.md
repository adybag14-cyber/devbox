# Windows capture wall time

The experiment starts with an in-memory, top-down BGRA frame and finishes
either at WIC-ready BGR bytes or at the JPEG read back from a WIC memory
stream at quality 70. It excludes GDI, focus, input, COM startup, base64,
MCP, video transport and application waits. These numbers do not predict
whole-agent latency or a stream frame rate.

The original at `6b1f5e0c9150cf80ed230f7f9b60a583b3b87797` sampled RGB,
then copied the entire result and reversed the channels for WIC. Direct C++
keeps BGR, skips the copy and computes the source columns once per frame.
The handwritten LLVM IR version uses the same column table and packs four
pixels into 12 bytes with a shuffle. A scalar tail handles remaining pixels.
The IR is an opt-in benchmark. The native build uses portable C++ so it
retains its existing CPU and compiler requirements.

## Results

Windows x64, Ryzen 9 7950X3D, Clang 22.1.2, matching `-O3 -march=x86-64-v3`.
Times in ms are median / p95 (nearest rank for p95). Each case used six
warmups and 36 interleaved timed samples per implementation, rotating order.
Every sample matched the original bytes, including JPEG output. There were
also 258 random pixel checks with varying alpha, widths 1–129 and both
sampling modes. Screens use deterministic synthetic patterns.

| Input → output | Stage | Original C++ | Direct C++ | Handwritten IR |
| --- | --- | ---: | ---: | ---: |
| 800×600 unchanged | pixels | 0.672 / 0.848 | 0.333 / 0.440 | 0.244 / 0.295 |
| 1920×1080 unchanged | pixels | 2.778 / 3.554 | 1.381 / 1.596 | 0.993 / 1.274 |
| 1920×1080 → 1600×900 | pixels | 3.550 / 4.197 | 1.097 / 1.364 | 0.997 / 1.219 |
| 3840×2160 → 1600×900 | pixels | 4.132 / 4.302 | 1.637 / 2.000 | 1.446 / 1.654 |
| 3840×2160 unchanged | pixels | 13.593 / 14.544 | 5.854 / 6.198 | 4.193 / 4.792 |
| 800×600 unchanged | through JPEG | 1.719 / 2.188 | 1.266 / 1.693 | 1.205 / 1.580 |
| 1920×1080 unchanged | through JPEG | 7.078 / 8.585 | 5.410 / 6.254 | 5.046 / 5.578 |
| 1920×1080 → 1600×900 | through JPEG | 7.103 / 7.679 | 4.544 / 5.079 | 4.189 / 4.825 |
| 3840×2160 → 1600×900 | through JPEG | 7.596 / 7.942 | 5.175 / 5.433 | 5.030 / 5.303 |
| 3840×2160 unchanged | through JPEG | 31.905 / 33.674 | 23.382 / 25.872 | 22.296 / 24.507 |

The repeat also favoured IR at the median, but 4K → 1600 JPEG was close
(3.838 versus 3.873 ms for direct C++) and IR had the higher p95
(4.687 versus 4.530 ms). A separate MSVC 19.52 /O2 /MT build linked with
the same IR object recorded 7.545, 5.131 and 4.542 ms median respectively
for 1080p → 1600 through JPEG. MSVC used its default instruction set.
Absolute times fluctuate between runs. Most savings come from eliminating
redundant work before encoding.

## Reproduce

Run in an x64 VS Developer PowerShell on a CPU supporting x86-64-v3, with
Clang on PATH. The benchmark needs the baseline commit in local history.

```powershell
New-Item -ItemType Directory -Force .cpp-build | Out-Null
git show 6b1f5e0c9150cf80ed230f7f9b60a583b3b87797:cpp-mcp/include/devbox/capture_pixels.hpp | Set-Content -Encoding utf8 .cpp-build/previous_pixels.hpp
clang -O3 -march=x86-64-v3 -c cpp-mcp/benchmarks/capture_pixels.ll -o .cpp-build/pack.obj
clang++ -std=c++23 -O3 -march=x86-64-v3 -Icpp-mcp/include -I.cpp-build cpp-mcp/benchmarks/capture_pixels.cpp .cpp-build/pack.obj -o .cpp-build/pixel-compare.exe -Xlinker ole32.lib -Xlinker windowscodecs.lib
.\.cpp-build\pixel-compare.exe > .cpp-build/windows-pixel-clang.csv
```

The CSV includes each timed trial in microseconds. The first measured
Clang binary SHA-256 was `f927b66a34f792502a0eec5febfad1aedc0f02c26c879a67a88ca13f47a48b5f`
and its CSV SHA-256 was `d27618b6b56f0c0968a49cb49938df927191a645ff3224794c31b747971c5c57`.
