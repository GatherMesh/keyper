"""Drive the real radio selection, probing and request code using a virtual clock."""
from pathlib import Path
import subprocess
import tempfile

root = Path(__file__).resolve().parents[1]
code = (root / 'src/mesh.cpp').read_text()
test = r'''
#include "mesh_protocol.h"
#include <cassert>
#include <string>
#include <sys/time.h>
using namespace gw::mesh;
using String = std::string;
constexpr size_t ESP_NOW_KEY_LEN = 16;
struct Logger { void printf(const char*, ...) {} } Log;
'''
test += code[code.index('struct Peer {'):code.index('StaticQueue_t queueState')]
test += r'''
uint32_t clockMs;
uint32_t millis() { return clockMs; }
void esp_fill_random(uint64_t* ptr, size_t) { static unsigned n; *ptr=++n; }
bool pending;
void signalWake() { pending = true; }
bool wakePending() { return pending; }
int failInit = -1;
void stopRadio() { active = false; }
bool tune(uint8_t ch) { channel=ch; return true; }
bool startRadio(const uint8_t* pmk) {
  assert(!active && pmk[0] == current+10);
  assert(peers[0].lmk[0] == current+20 && peers[0].auth[0] == current+30);
  active = true;
  return int(current) != failInit;
}
unsigned actual[] = {1,6,11};
bool present[] = {true,true,true};
bool wrongSession;
Frame last;
void send(const Peer& peer, Frame& frame) {
  assert(active && &peer == peers);
  last = frame;
}
bool receive(Frame& f, uint32_t ms, const Peer*) {
  clockMs += ms;
  if (!present[current] || actual[current] != channel) return false;
  f = last;
  f.kind = last.kind == Probe ? Pong : Ready;
  if (wrongSession) ++f.session;
  f.challenge = 42;
  return true;
}
int writes;
bool lostReply;
int status=200;
bool transmit(const Peer&, Frame&, Kind, const String&, Frame*) { ++writes; return true; }
bool collect(const Peer&, Frame& f, Kind, String&, const Frame*) {
  f.status = status; return !lostReply;
}
'''
test += code[code.index('bool handshake('):code.index('}  // namespace\n')]
test += code[code.index('int request('):code.index('// The broker callback')]
test += r'''
int main() {
  routeCount=3; leaf=true; count=1;
  for (unsigned i=0; i<routeCount; ++i) {
    routes[i].channel = actual[i];
    routes[i].pmk[0]=10+i; routes[i].peer.lmk[0]=20+i; routes[i].peer.auth[0]=30+i;
  }
  assert(selectRoute(0));
  String out;
  auto poll=[&] { return request("/jobs", "{}",out); };
  assert(poll()==200 && current==0);
  // Standby sampling must restore the active channel and peer.
  clockMs += 16000; checkRoutes(); checkRoutes();
  assert(health[1].reachable && current==0 && channel==1);
  present[0]=false;
  const auto lostAt = lastCheck;
  clockMs=lostAt+999; checkRoutes();
  assert(misses==0);
  clockMs+=1; checkRoutes();
  assert(current==0 && !pending && misses==1);
  clockMs=lostAt+1400; checkRoutes();
  assert(current==0 && !pending && misses==2);
  clockMs=lostAt+1800; checkRoutes();
  assert(clockMs-lostAt<2000);
  assert(current==1 && pending && !health[0].reachable && channel==6);
  pending=false;
  assert(poll()==200);
  present[0]=true;
  clockMs+=5000; checkRoutes();
  assert(current==1); // healthy path does not flap
  // A busy relay can miss two probes. A fresh reply cancels the switch
  // and returns probing to its normal cadence.
  present[1]=false;
  clockMs+=1000; checkRoutes();
  clockMs+=400; checkRoutes();
  assert(current==1 && misses==2 && !pending);
  present[1]=true;
  clockMs+=400; checkRoutes();
  assert(current==1 && misses==0 && !pending && health[1].reachable);
  // A total outage doesn't generate an endless stream of wake hints.
  present[0]=present[1]=present[2]=false;
  for (int n=0; n<3; ++n) { clockMs+=4000; checkRoutes(); }
  assert(!pending && current==1 && !health[1].reachable);
  present[1]=present[2]=true;
  clockMs+=1000; checkRoutes();
  assert(!pending && !health[1].reachable); // offline backoff
  clockMs+=4000; checkRoutes();
  assert(pending && current==1 && health[1].reachable);
  pending=false;
  present[1]=false;
  assert(poll()==200 && current==2 && channel==11);
  // Channel changed while all other relays are unavailable.
  present[0]=false; actual[2]=9;
  assert(poll()==200 && current==2 && routes[2].channel==9);
  // No response, stale response and a failed radio reinit cannot authorize a send.
  int before=writes;
  wrongSession=true;
  assert(poll()==-1 && writes==before);
  wrongSession=false; present[2]=false;
  assert(poll()==-1 && writes==before);
  present[0]=true; present[1]=true; failInit=0;
  assert(poll()==200 && current==1);
  // A lost reply or cloud failure never replays the POST.
  pending=false; failInit=-1; lostReply=true; before=writes;
  assert(poll()==-1 && writes==before+1 && current==0 && pending);
  pending=false;
  lostReply=false; status=503;
  assert(poll()==503 && writes==before+2 && current==1 && !pending);
  // A failed backup probe cannot move the active route.
  present[0]=false; status=401;
  assert(poll()==401 && current==1);
  present[0]=true;
  status=200;
  assert(poll()==200);
  routeCount=1;
  assert(poll()==200 && current==0);
}
'''
with tempfile.TemporaryDirectory() as folder:
    source = Path(folder) / 'test.cpp'
    source.write_text(test)
    subprocess.run(['c++','-std=c++17','-I'+str(root/'src'),str(source),'-o',str(source.with_suffix(''))],check=True)
    subprocess.run([str(source.with_suffix(''))],check=True,timeout=10)
print('Mesh failover, key isolation, probe freshness, recovery and ambiguous POST checks passed')
