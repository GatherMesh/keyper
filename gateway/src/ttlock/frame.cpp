#include "frame.h"

#include <utility>

#include "aes.h"
#include "constants.h"
#include "crc.h"

namespace ttlock {

Bytes buildFrame(const LockVersion& v, uint8_t command, const Bytes& plaintext, const Bytes& key) {
  Bytes data = plaintext.empty() ? Bytes{} : aesEncrypt(plaintext, key);
  if ((!plaintext.empty() && data.empty()) || data.size() > 255) return {};
  Bytes org = u16be(v.groupId);
  Bytes subOrg = u16be(v.orgId);
  Bytes frame(12 + data.size() + 1, 0);
  frame[0] = HEADER0;
  frame[1] = HEADER1;
  frame[2] = v.protocolType;
  frame[3] = v.subVersion;
  frame[4] = v.scene;
  frame[5] = org[0];
  frame[6] = org[1];
  frame[7] = subOrg[0];
  frame[8] = subOrg[1];
  frame[9] = command;
  frame[10] = APP_COMMAND;
  frame[11] = (uint8_t)data.size();
  for (size_t i = 0; i < data.size(); i++) frame[12 + i] = data[i];
  frame[frame.size() - 1] = crc8Maxim(frame.data(), frame.size() - 1);
  return frame;
}

ParsedFrame parseFrame(const uint8_t* buf, size_t len, const Bytes& key) {
  ParsedFrame f;
  if (!buf || len < 13 || buf[0] != HEADER0 || buf[1] != HEADER1 ||
      len != 13u + buf[11] || buf[11] % 16 != 0 || crc8Maxim(buf, len - 1) != buf[len - 1])
    return f;
  f.crcValid = true;
  f.version.protocolType = buf[2];
  f.version.subVersion = buf[3];
  f.version.scene = buf[4];
  f.version.groupId = (uint16_t)((buf[5] << 8) | buf[6]);
  f.version.orgId = (uint16_t)((buf[7] << 8) | buf[8]);
  f.command = buf[9];
  f.encrypt = buf[10];

  uint8_t dlen = buf[11];
  Bytes enc(buf + 12, buf + 12 + dlen);
  f.data = enc.empty() ? Bytes{} : aesDecrypt(enc, key);
  if (f.data.size() >= 2) {
    f.hasResponseCode = true;
    f.responseCode = f.data[1];
    f.payload = Bytes(f.data.begin() + 2, f.data.end());
  }
  return f;
}

std::vector<ParsedFrame> FrameParser::push(const uint8_t* chunk, size_t len, const Bytes& key) {
  for (size_t i = 0; i < len; i++) buf_.push_back(chunk[i]);  // avoid vector range-insert
  std::vector<ParsedFrame> out;
  for (;;) {
    // Resync to a header.
    int start = -1;
    for (size_t i = 0; i + 1 < buf_.size(); i++) {
      if (buf_[i] == HEADER0 && buf_[i + 1] == HEADER1) {
        start = (int)i;
        break;
      }
    }
    if (start < 0) {
      // keep at most 1 trailing byte (could be a lone 0x7F awaiting 0x5A)
      if (buf_.size() > 1) buf_.erase(buf_.begin(), buf_.end() - 1);
      break;
    }
    if (start > 0) buf_.erase(buf_.begin(), buf_.begin() + start);
    if (buf_.size() < 12) break;             // need the header to know the length
    if (buf_[11] == 0 || buf_[11] % 16 != 0) {
      buf_.erase(buf_.begin());
      continue;
    }
    size_t total = 12 + buf_[11] + 1;
    if (buf_.size() < total) break;          // wait for more chunks
    auto frame = parseFrame(buf_.data(), total, key);
    // Only complete V3 responses can acknowledge an operation. A corrupt
    // length may have swallowed the next header, so resync on CRC failure.
    if (!frame.crcValid) {
      buf_.erase(buf_.begin());
      continue;
    }
    if (frame.hasResponseCode) out.push_back(std::move(frame));
    buf_.erase(buf_.begin(), buf_.begin() + total);
  }
  return out;
}

}  // namespace ttlock
