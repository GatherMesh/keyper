"""Run both sides of the production stop-and-wait exchange over simulated queues."""
from pathlib import Path
import subprocess
import tempfile

root = Path(__file__).resolve().parents[1]
code = (root / 'src/mesh.cpp').read_text()
test = r'''
#include "mesh_protocol.h"
#include <cassert>
#include <condition_variable>
#include <deque>
#include <mutex>
#include <string>
#include <string_view>
#include <thread>
using namespace gw::mesh;
struct String : std::string {
  bool reserve(size_t n) { std::string::reserve(n); return true; }
  bool concat(const uint8_t* p, size_t n) { append((const char*)p,n); return true; }
};
struct Peer {};
Peer peers[1];
int channel = 6;
bool tune(int ch) { channel = ch; return true; }
void esp_fill_random(uint64_t* result, size_t) { *result = 123; }
uint32_t millis() {
  return std::chrono::duration_cast<std::chrono::milliseconds>(
    std::chrono::steady_clock::now().time_since_epoch()).count();
}
std::mutex lock;
std::condition_variable arrival;
std::deque<Frame> toLeaf, toHub;
thread_local bool leaf = false;
bool dropReady, dropMiddle, dropLastAck, dropResponse;
void send(const Peer&, Frame& f) {
  std::lock_guard<std::mutex> guard(lock);
  auto& q = leaf ? toHub : toLeaf;
  if (f.kind == Ready && dropReady) { dropReady = false; return; }
  if (f.kind == RequestAck && f.offset == chunk && dropMiddle) { dropMiddle = false; return; }
  if (f.kind == RequestAck && f.offset + chunk >= f.total && dropLastAck) { dropLastAck = false; return; }
  if (f.kind == Response && f.offset == chunk && dropResponse) { dropResponse = false; return; }
  if (f.kind == Request && f.offset == 0) {
    Frame stale = f;
    stale.challenge++;
    stale.data[0] ^= 1;
    q.push_back(stale);
  }
  q.push_back(f);
  arrival.notify_all();
}
bool receive(Frame& f, uint32_t ms, const Peer*) {
  auto& q = leaf ? toLeaf : toHub;
  std::unique_lock<std::mutex> guard(lock);
  arrival.wait_for(guard,std::chrono::milliseconds(ms),[&]{ return !q.empty(); });
  if (q.empty()) return false;
  f=q.front();
  q.pop_front();
  return true;
}
'''
test += code[code.index('bool transmit('):code.index('bool tune(')]
test += code[code.index('bool handshake('):code.index('bool selectRoute(')]
test += r'''
void roundtrip(size_t length, bool loss) {
  std::string payload(length, 'x');
  for (size_t i=0;i<length;i++) payload[i]=char(i);
  dropReady = dropMiddle = dropLastAck = dropResponse = loss;
  std::thread hub([&] {
    Frame f;
    assert(receive(f,1000,peers) && f.kind == Hello);
    f.challenge=987;
    f.kind=Ready;
    send(*peers,f);
    String body;
    assert(collect(*peers,f,Request,body) && body == payload);
    f.status=200;
    assert(transmit(*peers,f,Response,body));
  });
  leaf=true;
  Frame f{}, early{};
  f.route=1;
  assert(handshake(f));
  assert(transmit(*peers,f,Request,payload,&early));
  String out;
  assert(collect(*peers,f,Response,out,early.kind==Response ? &early : nullptr));
  assert(out == payload && f.status == 200);
  hub.join();
  assert(!dropReady && !dropMiddle && !dropLastAck && !dropResponse);
  assert(toLeaf.empty() && toHub.empty());
}
int main() {
  uint64_t last = 0;
  Frame hint{};
  hint.kind = Wake;
  hint.session = 1700000000000000ULL;
  assert(!acceptWake(hint, 0, last));
  assert(!acceptWake(hint, 1700000011, last));
  assert(!acceptWake(hint, 1699999989, last));
  assert(acceptWake(hint, 1700000000, last));
  assert(!acceptWake(hint, 1700000000, last));
  ++hint.session;
  hint.total = 1;
  assert(!acceptWake(hint, 1700000000, last));
  hint.total = 0;
  assert(acceptWake(hint, 1700000000, last));
  for (size_t n : {0,1,199,200,201,16384}) roundtrip(n, false);
  roundtrip(601, true);
  Frame f{};
  String out;
  f.total=maxBody+1;
  assert(append(f,out)==Part::Reject);
  f.total=450;
  f.offset=chunk;
  assert(append(f,out)==Part::Reject);
  f.offset=0;
  assert(append(f,out)==Part::More);
  assert(append(f,out)==Part::Duplicate);
  f.offset=1;
  assert(append(f,out)==Part::Reject);
  assert(!transmit(*peers,f,Request,std::string(maxBody+1,'a')));
}
'''
with tempfile.TemporaryDirectory() as folder:
    source = Path(folder) / 'check.cpp'
    source.write_text(test)
    binary = Path(folder) / 'test'
    subprocess.run(['c++', '-std=c++17', '-pthread', '-I' + str(root / 'src'),
                    str(source), '-o', str(binary)], check=True)
    subprocess.run([str(binary)], check=True, timeout=10)
print('Mesh: empty and 16 KiB transfers, loss, retries, duplicates, stale and malformed fragments passed')
