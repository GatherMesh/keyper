#pragma once

#include <string>
#include <string_view>

namespace gw {
struct ServerProfile {
  std::string base;
  std::string key;
  std::string ca;  // Optional PEM trust anchor for this server only.
};

// The same URL is consumed by HTTPClient for jobs and OTA. Keep its grammar
// deliberately small: DNS/IPv4, optional port and plain path components.
inline bool validBase(std::string_view base) {
  if (base.size() > 256 || base.substr(0, 8) != "https://") return false;
  base.remove_prefix(8);
  auto host = base.substr(0, base.find('/'));
  auto colon = host.find(':');
  if (colon != host.npos) {
    auto port = host.substr(colon + 1);
    if (port.empty() || port.size() > 5 || port.find_first_not_of("0123456789") != port.npos) return false;
    unsigned n = 0;
    for (char c : port) n = n * 10 + c - '0';
    if (!n || n > 65535) return false;
    host = host.substr(0, colon);
  }
  constexpr auto chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-";
  if (host.empty() || host.size() > 253 || host.find_first_not_of(chars) != host.npos ||
      host.front() == '.' || host.back() == '.' || host.find("..") != host.npos) return false;
  while (base.find('/') != base.npos) {
    base.remove_prefix(base.find('/') + 1);
    auto part = base.substr(0, base.find('/'));
    if (part.empty() || part == "." || part == ".." ||
        part.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._~-") != part.npos)
      return false;
  }
  return true;
}

inline bool validProfile(const ServerProfile& p) {
  if (!validBase(p.base) || p.key.empty() || p.key.size() > 256 || p.ca.size() > 3072) return false;
  for (unsigned char c : p.key) if (c < 33 || c > 126) return false;
  return p.ca.empty() || (p.ca.find("-----BEGIN CERTIFICATE-----") == 0 &&
                          p.ca.find("-----END CERTIFICATE-----") != p.ca.npos &&
                          p.ca.find('\0') == p.ca.npos);
}

const ServerProfile& activeServer();
bool standalone();
bool loadStandalone(ServerProfile& out);
bool saveStandalone(const ServerProfile& profile);
bool selectServer(bool useStandalone);
const std::string& standaloneBase();
void processServerOp(const std::string& op);
}  // namespace gw
