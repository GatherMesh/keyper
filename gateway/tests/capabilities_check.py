"""Run the real capability reader against simulated BLE replies, without hardware."""
from pathlib import Path
import subprocess
import tempfile

root = Path(__file__).resolve().parents[1]
source = (root / 'src/ttlock/lock.cpp').read_text()
method = source[source.index('OpResult TTLock::readFeatures('):source.index('OpResult TTLock::readBattery(')]
test = r'''
#include <cassert>
#include <string>
#include "commands.h"
#include "constants.h"
using namespace ttlock;
struct OpResult { bool success; std::string error; int code = -1; };
struct ParsedFrame { Bytes payload; bool success = true; };
OpResult resultFrom(const ParsedFrame& r) { return {r.success, "rejected", 0}; }
class TTLock {
 public:
  bool auth = true, transport = true;
  int sends = 0;
  ParsedFrame response{{100,0,0,0,1}, true};
  bool beginAdmin(std::string& err) { err = "authentication failed"; return auth; }
  bool send(uint8_t command, const Bytes& payload, ParsedFrame& out) {
    ++sends;
    assert(command == Cmd::SEARCH_DEVICE_FEATURE && payload.empty());
    out = response;
    return transport;
  }
  OpResult readFeatures(std::string& features);
};
'''
test += method + r'''
int main() {
  TTLock lock;
  std::string value = "old";
  assert(lock.readFeatures(value).success && value == "6400000001");
  lock.response.payload = {100,0,0,0,0};
  assert(lock.readFeatures(value).success && value == "6400000000");
  for (int size : {0,1,4,6,8}) {
    lock.response.payload.resize(size);
    value = "old";
    assert(!lock.readFeatures(value).success && value.empty());
  }
  lock.response = {{100,0,0,0,1}, false};
  assert(!lock.readFeatures(value).success && value.empty());
  lock.transport = false;
  assert(lock.readFeatures(value).error == "capability read timed out");
  lock.auth = false;
  const int sends = lock.sends;
  assert(lock.readFeatures(value).error == "authentication failed" && lock.sends == sends);
}
'''
with tempfile.TemporaryDirectory() as tmp:
    cpp = Path(tmp) / 'check.cpp'
    cpp.write_text(test)
    binary = str(Path(tmp) / 'check')
    subprocess.run(['c++', '-std=c++17', '-I' + str(root / 'src/ttlock'),
                    '-I' + str(root / 'test/stub'), str(cpp),
                    str(root / 'src/ttlock/commands.cpp'), '-o', binary], check=True)
    subprocess.run([binary], check=True)
print('Gateway capability reader: success, malformed replies, rejection, timeout and auth checks passed')
