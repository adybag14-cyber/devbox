// Opt-in experiment. See docs/capture-pixels.md for the pinned baseline header.
#include "devbox/capture_pixels.hpp"
#include "previous_pixels.hpp"
#include <algorithm>
#include <array>
#include <chrono>
#include <iostream>
#include <random>
#ifdef _WIN32
#define NOMINMAX
#include <wincodec.h>
#include <windows.h>
#include <wrl/client.h>
#endif

using Bytes = std::vector<std::uint8_t>;
extern "C" void pack_bgr(const std::uint8_t*, std::uint8_t*, const unsigned*, std::uint64_t);

struct Case {
    unsigned sw, sh, w, h;
};

Bytes convert(int variant, const Bytes& input, Case s) {
    const auto [sw, sh, w, h] = s;
    const auto n = std::size_t(w) * h;
    Bytes out(n * 3);
    if (variant == 0) {
        devbox::sample_bgra_to_rgb(input, sw, sh, out, w, h, [] {});
        auto bgr = out;
        for (std::size_t i = 0; i < bgr.size(); i += 3)
            std::swap(bgr[i], bgr[i + 2]);
        return bgr;
    }
    if (variant == 1) {
        devbox::sample_bgra_to_bgr(input, sw, sh, out, w, h, [] {});
    } else if (w == sw && h == sh) {
        pack_bgr(input.data(), out.data(), nullptr, n);
    } else {
        std::vector<unsigned> columns(w);
        for (unsigned x = 0; x < w; ++x)
            columns[x] = static_cast<unsigned>(std::uint64_t(x) * sw / w);
        for (unsigned y = 0; y < h; ++y)
            pack_bgr(input.data() + (std::uint64_t(y) * sh / h) * sw * 4, out.data() + std::size_t(y) * w * 3,
                     columns.data(), w);
    }
    return out;
}

#ifdef _WIN32
// Include the codec and memory stream in the second timing, with the same
// pixel format and quality as the default native observation.
void check(HRESULT hr) {
    if (FAILED(hr))
        throw std::runtime_error("WIC failure " + std::to_string(hr));
}
Bytes jpeg(Bytes pixels, Case s) {
    using Microsoft::WRL::ComPtr;
    ComPtr<IWICImagingFactory> factory;
    ComPtr<IStream> stream;
    ComPtr<IWICBitmapEncoder> encoder;
    ComPtr<IWICBitmapFrameEncode> frame;
    ComPtr<IPropertyBag2> options;
    check(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory)));
    check(CreateStreamOnHGlobal(nullptr, TRUE, &stream));
    check(factory->CreateEncoder(GUID_ContainerFormatJpeg, nullptr, &encoder));
    check(encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache));
    check(encoder->CreateNewFrame(&frame, &options));
    PROPBAG2 quality{};
    quality.pstrName = const_cast<wchar_t*>(L"ImageQuality");
    VARIANT value{};
    value.vt = VT_R4;
    value.fltVal = 0.7f;
    check(options->Write(1, &quality, &value));
    check(frame->Initialize(options.Get()));
    check(frame->SetSize(s.w, s.h));
    auto format = GUID_WICPixelFormat24bppBGR;
    check(frame->SetPixelFormat(&format));
    if (format != GUID_WICPixelFormat24bppBGR)
        throw std::runtime_error("WIC changed format");
    check(frame->WritePixels(s.h, s.w * 3, static_cast<UINT>(pixels.size()), pixels.data()));
    check(frame->Commit());
    check(encoder->Commit());
    STATSTG stat{};
    check(stream->Stat(&stat, STATFLAG_NONAME));
    check(stream->Seek({}, STREAM_SEEK_SET, nullptr));
    Bytes result(stat.cbSize.LowPart);
    ULONG received{};
    check(stream->Read(result.data(), stat.cbSize.LowPart, &received));
    if (received != result.size())
        throw std::runtime_error("Incomplete JPEG");
    return result;
}
#endif

int main() {
    std::mt19937 rng(427);
    // Exercise every vector tail in both modes with varying alpha and row stride.
    for (unsigned width = 1; width <= 129; ++width) {
        for (const auto sw : {width, width * 3 + 1}) {
            Case s{sw, 7, width, sw == width ? 7u : 5u};
            Bytes input(sw * 7 * 4);
            for (auto& b : input)
                b = static_cast<std::uint8_t>(rng());
            if (convert(0, input, s) != convert(1, input, s) || convert(0, input, s) != convert(2, input, s))
                throw std::runtime_error("Pixel mismatch");
        }
    }
#ifdef _WIN32
    check(CoInitializeEx(nullptr, COINIT_MULTITHREADED));
#endif
    std::cout << "sw,sh,w,h,stage,round,variant,us,bytes\n";
    for (const Case s : {Case{800, 600, 800, 600}, Case{1920, 1080, 1920, 1080}, Case{1920, 1080, 1600, 900},
                         Case{3840, 2160, 1600, 900}, Case{3840, 2160, 3840, 2160}}) {
        Bytes input(std::size_t(s.sw) * s.sh * 4);
        for (unsigned y = 0; y < s.sh; ++y)
            for (unsigned x = 0; x < s.sw; ++x) {
                auto* p = input.data() + (std::size_t(y) * s.sw + x) * 4;
                p[0] = static_cast<std::uint8_t>(x / 8 + y / 4);
                p[1] = static_cast<std::uint8_t>((x % 29 < 3 ? 234 : 30) + y / 16);
                p[2] = static_cast<std::uint8_t>((y % 20 < 15 ? x / 20 : 220));
                p[3] = 255;
            }
        for (int stage = 0; stage < 2; ++stage) {
#ifndef _WIN32
            if (stage)
                break;
#endif
            auto run = [&](int v) {
                auto output = convert(v, input, s);
#ifdef _WIN32
                if (stage)
                    return jpeg(std::move(output), s);
#endif
                return output;
            };
            const auto reference = run(0);
            for (int round = -6; round < 36; ++round) {
                // Each implementation runs first, second and last equally often.
                for (int pos = 0; pos < 3; ++pos) {
                    auto v = (round + 6 + (round % 2 ? 2 - pos : pos)) % 3;
                    auto start = std::chrono::steady_clock::now();
                    auto bytes = run(v);
                    auto us =
                        std::chrono::duration<double, std::micro>(std::chrono::steady_clock::now() - start);
                    if (bytes != reference)
                        throw std::runtime_error("Output mismatch");
                    if (round >= 0)
                        std::cout << s.sw << ',' << s.sh << ',' << s.w << ',' << s.h << ','
                                  << (stage ? "jpeg" : "pixels") << ',' << round << ','
                                  << std::array{"original", "direct", "ir"}[v] << ',' << us.count() << ','
                                  << bytes.size() << '\n';
                }
            }
        }
    }
#ifdef _WIN32
    CoUninitialize();
#endif
}
