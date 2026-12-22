"""Run the production BLE trace helpers with tracing enabled and disabled."""
from pathlib import Path
import subprocess
import tempfile

root = Path(__file__).resolve().parents[1]
source = (root / 'src/ttlock/lock.cpp').read_text()
trace = source[source.index('static void traceTx'):source.index('bool TTLock::send(')]
stub = r'''
#include <cassert>
#include <cstdio>
#include <string>
#include "ttlock/frame.h"
using namespace ttlock;
namespace gw {
bool bleTxLog = false;
struct {
  std::string lines;
  template<class... T> void printf(const char* fmt, T... args) {
    char line[512];
    snprintf(line, sizeof(line), fmt, args...);
    lines += line;
  }
} Log;
}
'''
test = r'''
int main() {
  ParsedFrame reply;
  reply.data = {0x19, 1, 0xab, 0xcd, 0xef};
  reply.payload = {0xab, 0xcd, 0xef};
  reply.responseCode = 1;
  reply.hasResponseCode = reply.crcValid = true;
  traceTx(0x19);
  traceRx(reply);
  assert(gw::Log.lines.empty());
  gw::bleTxLog = true;
  traceTx(0x19);
  traceRx(reply);
  assert(gw::Log.lines == "[tx] cmd=0x19\n[rx] echo=0x19 status=0x01 crc=1\n");
}
'''
with tempfile.TemporaryDirectory() as tmp:
    cpp = Path(tmp) / 'trace.cpp'
    cpp.write_text(stub + trace + test)
    binary = str(cpp.with_suffix(''))
    subprocess.run(['c++', '-std=c++17', '-fsanitize=undefined',
                    '-I' + str(root / 'src'), str(cpp), '-o', binary], check=True)
    subprocess.run([binary], check=True, timeout=10)
