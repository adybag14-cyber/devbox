#pragma once
#include "capture.hpp"
#include <algorithm>
#include <memory>
#include <thread>

namespace devbox {
// Expand a drag in image coordinates before either backend consumes an ID.
Json computer_drag_path(const Json& args);

// Schedule from absolute deadlines so per-event overhead doesn't accumulate.
// The caller owns the button and releases it even when a check throws.
template <class Check, class Move>
void computer_pointer_motion(std::size_t count, std::uint64_t hold, std::uint64_t duration,
                             std::uint64_t drop, Check check, Move move) {
    const auto start = Clock::now();
    auto wait = [&](std::uint64_t ms) {
        const auto until = start + Millis(static_cast<Millis::rep>(ms));
        while (Clock::now() < until) {
            check();
            std::this_thread::sleep_until(std::min(until, Clock::now() + Millis(10)));
        }
    };
    for (std::size_t i = 1; i < count; ++i) {
        wait(hold + duration * i / (count - 1));
        move(i);
    }
    wait(hold + (count > 1 ? duration + drop : 0));
    check();
}

class ComputerUse {
    struct Impl;
    std::unique_ptr<Impl> impl_;

  public:
    explicit ComputerUse(bool allow_broker = true);
    ~ComputerUse();
    ComputerUse(const ComputerUse&) = delete;
    ComputerUse& operator=(const ComputerUse&) = delete;
    Json windows(const Json& arguments, const Cancel& cancel);
    ImageCapture perform(const Json& arguments, const Cancel& cancel);
};
// Local-only IPC for an authenticated service running outside the interactive session.
Json computer_broker_call(std::string_view pipe, std::string_view operation, const Json& arguments,
                          const Cancel& cancel);
int run_computer_broker(std::string_view pipe, const std::function<bool()>& stopping);
// Coordinates are physical screen pixels; this only captures and never injects input.
ImageCapture native_capture_region(int left, int top, int width, int height, unsigned max_width,
                                   unsigned quality, const Cancel& cancel);
} // namespace devbox
