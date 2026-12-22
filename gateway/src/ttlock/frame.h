#pragma once
// Command frame build/parse + notification reassembly for protocol_type >= 5
// (the V3/AES generation) — port of src/ttlock-core/protocol/envelope.ts.
//
// Frame: [0]=7F [1]=5A [2]=protoType [3]=subVer [4]=scene [5..6]=groupId(BE)
//        [7..8]=orgId(BE) [9]=command [10]=encrypt(0xAA) [11]=len [12..]=AES(data) [last]=crc8
#include "bytes.h"

namespace ttlock {

struct LockVersion {
  uint8_t protocolType = 5;
  uint8_t subVersion = 3;
  uint8_t scene = 1;
  uint16_t groupId = 1;
  uint16_t orgId = 1;
};

struct ParsedFrame {
  LockVersion version;
  uint8_t command = 0;
  uint8_t encrypt = 0;
  Bytes data;                  // decrypted [cmd][status][payload...] (PKCS7-stripped)
  bool hasResponseCode = false;
  uint8_t responseCode = 0;    // data[1]; 0x01 = success
  Bytes payload;               // data with leading [cmd][status] removed
  bool crcValid = false;
};

// A non-empty plaintext is AES-CBC encrypted; an EMPTY payload is sent as len=0 with
// no data and no encryption (matches the SDK — empty commands carry zero bytes).
Bytes buildFrame(const LockVersion& v, uint8_t command, const Bytes& plaintext, const Bytes& key);

ParsedFrame parseFrame(const uint8_t* buf, size_t len, const Bytes& key);

// Reassembles 20-byte notification chunks into whole frames. The lock streams a
// response as several notifications; we buffer until a full 0x7F 0x5A ... frame is
// available (length known from offset 11) then emit it.
class FrameParser {
 public:
  std::vector<ParsedFrame> push(const uint8_t* chunk, size_t len, const Bytes& key);
  void reset() { buf_.clear(); }

 private:
  Bytes buf_;
};

}  // namespace ttlock
