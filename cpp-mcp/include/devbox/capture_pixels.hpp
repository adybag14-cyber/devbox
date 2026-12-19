#pragma once
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <limits>
#include <span>
#include <stdexcept>
#include <vector>

namespace devbox {
// Disjoint, tightly packed, top-down rows. Keep WIC's 24bpp BGR order all
// the way from the DIB to WritePixels, dropping just the alpha channel.
template <class Check>
void sample_bgra_to_bgr(std::span<const std::uint8_t> bgra, unsigned source_width, unsigned source_height,
                        std::span<std::uint8_t> bgr, unsigned width, unsigned height, Check check) {
    const auto source_pixels = static_cast<std::uint64_t>(source_width) * source_height;
    const auto pixels = static_cast<std::uint64_t>(width) * height;
    if (!width || !height || width > source_width || height > source_height ||
        source_pixels > std::numeric_limits<std::size_t>::max() / 4 ||
        pixels > std::numeric_limits<std::size_t>::max() / 3 || bgra.size() != source_pixels * 4 ||
        bgr.size() != pixels * 3)
        throw std::invalid_argument("Invalid BGRA/BGR sampling dimensions or buffer sizes");
    check();
    if (width == source_width && height == source_height) {
        for (std::size_t i = 0; i < static_cast<std::size_t>(pixels); ++i)
            std::memcpy(bgr.data() + i * 3, bgra.data() + i * 4, 3);
        return;
    }
    // Nearest-neighbour columns are identical for every row.
    std::vector<unsigned> columns(width);
    for (unsigned x = 0; x < width; ++x)
        columns[x] = static_cast<unsigned>(static_cast<std::uint64_t>(x) * source_width / width);
    for (unsigned y = 0; y < height; ++y) {
        check();
        const auto source_y = static_cast<std::uint64_t>(y) * source_height / height;
        const auto* row = bgra.data() + static_cast<std::size_t>(source_y * source_width) * 4;
        auto* out = bgr.data() + static_cast<std::size_t>(y) * width * 3;
        for (unsigned x = 0; x < width; ++x)
            std::memcpy(out + static_cast<std::size_t>(x) * 3, row + static_cast<std::size_t>(columns[x]) * 4,
                        3);
    }
}
} // namespace devbox
