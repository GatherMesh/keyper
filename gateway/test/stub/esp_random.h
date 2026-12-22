#pragma once
// Host-build stub — see esp_system.h. Nonces don't need to be random for a parser
// self-check, only present.
#include <cstdint>
inline uint32_t esp_random() { return 0; }
