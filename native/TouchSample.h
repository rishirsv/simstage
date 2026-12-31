#pragma once

#include <CoreGraphics/CoreGraphics.h>
#include <stdint.h>

// Both endpoints are arm64. Coordinates are fractions of the unrotated display.
typedef struct {
    CGPoint points[2];
    uint64_t contacts;
} TouchSample;
