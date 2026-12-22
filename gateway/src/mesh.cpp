#include "mesh.h"
#include "mesh_protocol.h"
#include "gwlog.h"
#include "mqtt_wake.h"
#include "ota_guard.h"

#include <Preferences.h>
#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include <freertos/queue.h>
extern "C" {
#include <mbedtls/constant_time.h>
}
#include <mbedtls/md.h>
#include <sys/time.h>

namespace gw::mesh {
namespace {
struct Peer {
  char id[64];
  uint8_t mac[6], lmk[16], auth[32];
};
struct Saved {
  Peer peer;
  uint8_t channel;
  uint8_t pmk[ESP_NOW_KEY_LEN];
};
struct Rx {
  Frame frame;
  uint8_t mac[6];
  int8_t rssi;
};
constexpr unsigned maxPeers = 4;
Peer peers[maxPeers];
unsigned count;
bool leaf, active;
uint8_t channel;
// Persist contiguous Saved records. A legacy mesh1 blob is exactly one record.
constexpr unsigned maxRoutes = 3;
constexpr unsigned missedProbes = 3;
Saved routes[maxRoutes];
struct Health {
  uint64_t lastWake;
  int8_t rssi;
  bool checked, reachable;
};
Health health[maxRoutes];
unsigned routeCount, current, misses, standby;
uint32_t lastCheck, lastStandby, lastErrorWake;
StaticQueue_t queueState;
uint8_t storage[4 * sizeof(Rx)];
QueueHandle_t inbox;
struct Target { char id[64]; };
StaticQueue_t targetState;
uint8_t targetStorage[maxPeers * sizeof(Target)];
const auto targets = xQueueCreateStatic(maxPeers, sizeof(Target), targetStorage, &targetState);

bool decodeHex(const char* s, uint8_t* out, size_t n) {
  if (!s || strlen(s) != 2*n) return false;
  auto digit = [](char c) { return c >= '0' && c <= '9' ? c - '0' :
                                  c >= 'a' && c <= 'f' ? c - 'a' + 10 : -1; };
  for (size_t i = 0; i < n; ++i) {
    int a = digit(*s++), b = digit(*s++);
    if (a < 0 || b < 0) return false;
    out[i] = (a << 4) | b;
  }
  return true;
}

bool parsePeer(JsonObjectConst obj, Peer& p) {
  const char* id = obj["id"] | "";
  uint8_t secret[48];
  if (!*id || strlen(id) >= sizeof p.id || strspn(id,
      "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-") != strlen(id) ||
      !decodeHex(obj["mac"], p.mac, 6) || (p.mac[0] & 1) ||
      !decodeHex(obj["secret"], secret, sizeof secret)) return false;
  strcpy(p.id, id);
  memcpy(p.lmk, secret, 16);
  memcpy(p.auth, secret + 16, 32);
  return true;
}

// The WiFi callback only copies a bounded packet. Trust neither a sender MAC
// nor broadcast traffic as authorization to process a lock operation.
void enqueue(const esp_now_recv_info_t* info, const uint8_t* bytes, int n) {
  if (n != wireSize || !info->rx_ctrl || (info->des_addr[0] & 1)) return;
  Rx rx{};
  memcpy(&rx.frame, bytes, n);
  memcpy(rx.mac, info->src_addr, 6);
  rx.rssi = info->rx_ctrl->rssi;
  xQueueSend(inbox, &rx, 0);
}

bool startRadio(const uint8_t* pmk) {
  if (!inbox) inbox = xQueueCreateStatic(4, sizeof(Rx), storage, &queueState);
  xQueueReset(inbox);
  if (esp_now_init() != ESP_OK) return false;
  active = true;
  if (esp_now_set_pmk(pmk) != ESP_OK || esp_now_register_recv_cb(enqueue) != ESP_OK) return false;
  for (unsigned i = 0; i < count; ++i) {
    esp_now_peer_info_t peer{};
    peer.ifidx = WIFI_IF_STA;
    peer.encrypt = true;
    memcpy(peer.peer_addr, peers[i].mac, 6);
    memcpy(peer.lmk, peers[i].lmk, 16);
    if (esp_now_add_peer(&peer) != ESP_OK) return false;
  }
  return true;
}

bool authenticate(const Peer& peer, Frame& f, bool sign) {
  uint8_t digest[32];
  if (mbedtls_md_hmac(mbedtls_md_info_from_type(MBEDTLS_MD_SHA256), peer.auth, 32,
      reinterpret_cast<const uint8_t*>(&f), offsetof(Frame, tag), digest)) return false;
  if (!sign) return mbedtls_ct_memcmp(digest, f.tag, sizeof f.tag) == 0;
  memcpy(f.tag, digest, sizeof f.tag);
  return true;
}

void send(const Peer& peer, Frame& f) {
  if (authenticate(peer, f, true))
    esp_now_send(peer.mac, reinterpret_cast<uint8_t*>(&f), wireSize);
}

const Peer* receive(Frame& f, uint32_t ms, const Peer* expected = nullptr) {
  Rx rx;
  if (!xQueueReceive(inbox, &rx, pdMS_TO_TICKS(ms))) return nullptr;
  for (unsigned i = 0; i < count; ++i) {
    auto& p = peers[i];
    if ((!expected || &p == expected) && !memcmp(p.mac, rx.mac, 6) &&
        authenticate(p, rx.frame, false)) {
      if (leaf) health[current].rssi = rx.rssi;
      // Wake can also arrive while waiting for a response or fragment ACK.
      // Preserve the exchange and let the main loop do the actual claim.
      if (leaf && rx.frame.kind == Wake) {
        if (acceptWake(rx.frame, time(nullptr), health[current].lastWake)) signalWake();
        return nullptr;
      }
      f = rx.frame;
      return &p;
    }
  }
  return nullptr;
}

bool transmit(const Peer& peer, Frame& f, Kind kind, std::string_view body,
              Frame* early = nullptr) {
  if (body.size() > maxBody) return false;
  f.kind = kind;
  f.total = body.size();
  for (f.offset = 0; ; f.offset += chunk) {
    memset(f.data, 0, chunk);
    const size_t n = std::min<size_t>(chunk, body.size() - f.offset);
    if (n) memcpy(f.data, body.data() + f.offset, n);
    const bool final = f.offset + n == body.size();
    bool acked = false;
    for (int attempt = 0; attempt < 5 && !acked; ++attempt) {
      send(peer, f);
      uint32_t start = millis();
      while (millis() - start < 180) {
        Frame ack;
        if (!receive(ack, 30, &peer) || !sameExchange(ack, f)) continue;
        // An authenticated response also confirms the final request fragment.
        if (early && final && ack.kind == Response && ack.offset == 0) {
          *early = ack;
          return true;
        }
        if (ack.kind == (kind == Request ? RequestAck : ResponseAck) && ack.offset == f.offset) {
          acked = true;
          break;
        }
      }
    }
    // The relay can already be inside HTTPS if the last ACK was lost.
    if (final) return acked || kind == Request;
    if (!acked) return false;
  }
}

bool collect(const Peer& peer, Frame& exchange, Kind kind, String& out, const Frame* early = nullptr) {
  uint32_t last = millis();
  out.clear();
  while (millis() - last < (out.length() || kind == Request ? 1500U : 20000U)) {
    Frame f;
    if (early) {
      f = *early;
      early = nullptr;
    } else if (!receive(f, 50, &peer)) continue;
    if (kind == Request && f.kind == Hello && f.session == exchange.session &&
        f.route == exchange.route) {
      send(peer, exchange);
      continue;
    }
    if (f.kind != kind || !sameExchange(f, exchange)) continue;
    if (out.length() && (f.total != exchange.total || f.status != exchange.status)) return false;
    Part part = append(f, out);
    if (part == Part::Reject) return false;
    exchange.total = f.total;
    exchange.status = f.status;
    exchange.epoch = f.epoch;
    f.kind = kind == Request ? RequestAck : ResponseAck;
    send(peer, f);
    if (part == Part::Done) return true;
    if (part == Part::More) last = millis();
  }
  return false;
}

bool tune(uint8_t ch) {
  if (esp_wifi_set_channel(ch, WIFI_SECOND_CHAN_NONE) != ESP_OK) return false;
  channel = ch;
  return true;
}

// A fresh challenge from each side binds all fragments and acknowledgements
// to this exchange, even across reboots. Only the unassociated leaf retunes.
bool handshake(Frame& f, unsigned attempts = 60, bool sweep = true) {
  auto& peer = peers[0];
  esp_fill_random(&f.session, sizeof f.session);
  f.kind = Hello;
  const auto original = channel;
  for (unsigned i = 0; i < attempts + (sweep ? 13 : 0); ++i) {
    if (i >= attempts && !tune(1 + (original + i - attempts) % 13)) continue;
    send(peer, f);
    const auto start = millis();
    while (millis() - start < 180) {
      Frame ready;
      if (receive(ready, 30, &peer) && ready.kind == Ready &&
          ready.session == f.session && ready.route == f.route) {
        f.challenge = ready.challenge;
        return true;
      }
    }
  }
  tune(original);
  return false;
}

// ESP-NOW has a single PMK per radio. Reinstall exactly one satellite peer
// before retuning to a different relay. No keys are exchanged over ESP-NOW.
bool selectRoute(unsigned index) {
  if (current == index && active) return true;
  stopRadio();
  current = index;
  const auto& route = routes[index];
  peers[0] = route.peer;
  if (tune(route.channel) && startRadio(route.pmk)) return true;
  stopRadio();
  return false;
}

void record(unsigned index, bool ok) {
  health[index].checked = true;
  health[index].reachable = ok;
  if (ok) routes[index].channel = channel;
}

bool probe(unsigned index) {
  if (!selectRoute(index)) return false;
  Frame ping{};
  ping.kind = Probe;
  esp_fill_random(&ping.session, sizeof ping.session);
  send(peers[0], ping);
  const auto start = millis();
  while (millis() - start < 90) {
    Frame reply;
    if (receive(reply, 15, peers) && reply.kind == Pong && reply.session == ping.session)
      return true;
  }
  return false;
}

void switched(bool upstreamError = false) {
  lastCheck = millis();
  misses = 0;
  Log.printf("[mesh] switched to %s on channel %u\n", peers[0].id, channel);
  // Check for work missed on the old route and publish fresh telemetry.
  // Limit extra polls if every relay has lost its cloud connection.
  if (upstreamError) {
    if (lastErrorWake && lastCheck - lastErrorWake < 10000) return;
    lastErrorWake = lastCheck;
  }
  signalWake();
}

void tryBackup(bool upstreamError) {
  const unsigned original = current;
  record(original, false);
  for (unsigned n = 1; n < routeCount; ++n) {
    const unsigned i = (original + n) % routeCount;
    record(i, probe(i));
    if (health[i].reachable) return switched(upstreamError);
  }
  selectRoute(original);
}

// Keep a working path until it fails. Briefly sample one standby at a time,
// restoring the active radio before resuming discovery.
void checkRoutes() {
  if (routeCount < 2 || wakePending()) return;
  const unsigned original = current;
  // A dead relay cannot forward MQTT wakes. Check once a second, confirm a
  // loss twice in quick succession, then back off if every route is down.
  const uint32_t interval = misses >= missedProbes ? 4000 : misses ? 400 : 1000;
  if (millis() - lastCheck >= interval) {
    lastCheck = millis();
    if (probe(original)) {
      if (misses >= missedProbes) signalWake(); // recovered after all routes were lost
      misses = 0;
      record(original, true);
    } else if (++misses >= missedProbes) {
      tryBackup(false);
    }
  } else if (!misses && millis() - lastStandby >= 15000) {
    lastStandby = millis();
    standby = (standby + 1) % routeCount;
    if (standby == original) standby = (standby + 1) % routeCount;
    record(standby, probe(standby));
    selectRoute(original);
  }
}

// Retry only the handshake. Once a request fragment has been sent the
// backend may have committed the job, so never replay it on a second relay.
bool openRoute(Frame& f) {
  if (routeCount == 1) {
    const bool ok = selectRoute(0) && handshake(f);
    record(0, ok);
    return ok;
  }
  const unsigned original = current;
  for (unsigned pass = 0; pass < 2; ++pass) {
    for (unsigned n = 0; n < routeCount; ++n) {
      const unsigned i = (original + n) % routeCount;
      const bool ok = selectRoute(i) && handshake(f, pass ? 0 : 3, pass != 0);
      record(i, ok);
      if (ok) {
        if (i != original) switched();
        return true;
      }
    }
  }
  selectRoute(original);
  return false;
}
}  // namespace

bool satellite() { return leaf; }
bool relay() { return active && !leaf; }
void stopRadio() {
  if (active) esp_now_deinit();
  active = false;
}

void leave() {
  Preferences prefs;
  if (prefs.begin("keyper", false) && prefs.isKey("mesh1") && prefs.remove("mesh1")) {
    prefs.end();
    Log.println("[mesh] returning to direct WiFi");
    ESP.restart();
  }
}

void boot() {
  Preferences prefs;
  if (!prefs.begin("keyper", true)) return;
  const auto size = prefs.getBytesLength("mesh1");
  leaf = size && size <= sizeof routes && size % sizeof(Saved) == 0 &&
         prefs.getBytes("mesh1", routes, size) == size;
  prefs.end();
  if (!leaf) return;
  routeCount = size / sizeof(Saved);
  count = 1;
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(false);
  WiFi.setSleep(false);
  unsigned first = 0;
  while (first < routeCount && !selectRoute(first)) ++first;
  if (first == routeCount) {
    Log.println("[mesh] radio unavailable, retrying on restart");
    delay(5000);
    ESP.restart();
  }
  Log.printf("[mesh] satellite via %s, channel %u\n", peers[0].id, channel);
}

void configure(JsonObjectConst cfg) {
  const char* mode = cfg["mode"] | "";
  if (!strcmp(mode, "mesh_only")) {
    if (leaf || otaPending()) return;
    const auto list = cfg["peers"].as<JsonArrayConst>();
    if (!list.size() || list.size() > maxRoutes) return;
    Saved saved[maxRoutes]{};
    unsigned n = 0;
    for (auto obj : list) {
      auto& route = saved[n];
      route.channel = obj["channel"] | (cfg["channel"] | 0);
      const char* pmk = obj["pmk"] | (cfg["pmk"] | "");
      if (!route.channel || route.channel > 13 ||
          !decodeHex(pmk, route.pmk, sizeof route.pmk) || !parsePeer(obj, route.peer)) return;
      for (unsigned j = 0; j < n; ++j)
        if (!strcmp(route.peer.id, saved[j].peer.id) ||
            !memcmp(route.peer.mac, saved[j].peer.mac, 6)) return;
      ++n;
    }
    Preferences prefs;
    const auto size = n * sizeof(Saved);
    if (!prefs.begin("keyper", false) ||
        prefs.putBytes("mesh1", saved, size) != size) {
      Log.println("[mesh] unable to persist link");
      return;
    }
    prefs.end();
    Log.println("[mesh] switching to mesh only");
    ESP.restart();
    return;
  }
  if (strcmp(mode, "wifi") && strcmp(mode, "mesh_wifi")) return;
  if (leaf) return leave();
  stopRadio();
  count = 0;
  if (!strcmp(mode, "wifi")) return;
  for (auto obj : cfg["peers"].as<JsonArrayConst>()) {
    if (count < maxPeers && parsePeer(obj, peers[count])) ++count;
  }
  // A relay has a single PMK for all peers. Only an empty relay can use a
  // temporary key while waiting for its first link to be provisioned.
  uint8_t pmk[ESP_NOW_KEY_LEN];
  if (!count) esp_fill_random(pmk, sizeof pmk);
  if ((count && !decodeHex(cfg["pmk"], pmk, sizeof pmk)) || !startRadio(pmk)) {
    stopRadio();
    Log.println("[mesh] relay failed to start");
  } else Log.printf("[mesh] relay ready, %u peer(s)\n", count);
}

void telemetry(JsonObject g) {
  g["meshFailover"] = true;
  g["meshMode"] = leaf ? "mesh_only" : relay() ? "mesh_wifi" : "wifi";
  g["meshChannel"] = leaf ? channel : WiFi.channel();
  if (leaf) {
    g["ip"] = "";
    g["ssid"] = "";
    g["bssid"] = "";
    g["rssi"] = health[current].rssi;
    auto paths = g["meshPaths"].to<JsonArray>();
    for (unsigned i = 0; i < routeCount; ++i) {
      auto p = paths.add<JsonObject>();
      p["id"] = routes[i].peer.id;
      p["channel"] = routes[i].channel;
      if (health[i].checked) p["reachable"] = health[i].reachable;
      if (health[i].reachable && health[i].rssi < 0) p["rssi"] = health[i].rssi;
    }
  }
}

int request(const std::string& path, const std::string& body, String& out) {
  Frame f{};
  while (f.route < std::size(paths) && paths[f.route] != path) ++f.route;
  if (f.route >= std::size(paths) || !leaf || body.size() > maxBody || !openRoute(f)) return -1;
  Frame early{};
  const bool complete = transmit(peers[0], f, Request, body, &early) &&
      collect(peers[0], f, Response, out, early.kind == Response ? &early : nullptr);
  if (!complete || f.status < 0 || f.status >= 500 || f.status == 401 || f.status == 403) {
    tryBackup(true);
    return complete ? f.status : -1;
  }
  lastErrorWake = 0;
  lastCheck = millis();
  misses = 0;
  if (f.epoch > 1609459200) {
    timeval tv{static_cast<time_t>(f.epoch), 0};
    settimeofday(&tv, nullptr);
  }
  return f.status;
}

// The broker callback never touches the peer table, radio or BLE stack.
void queueWake(std::string_view id) {
  Target target{};
  if (id.empty() || id.size() >= sizeof target.id ||
      id.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-")
        != std::string_view::npos) return;
  memcpy(target.id, id.data(), id.size());
  xQueueSend(targets, &target, 0); // bounded, normal polls recover dropped hints
}

bool forwardPending() { return relay() && count && uxQueueMessagesWaiting(targets); }

void pollWake() {
  if (!leaf) return;
  if (!active && !selectRoute(current)) return;
  Frame ignored;
  for (unsigned n = uxQueueMessagesWaiting(inbox); n; --n) receive(ignored, 0);
  checkRoutes();
}

void service() {
  if (!relay() || !count) return;
  Frame f{};
  const Peer* peer = nullptr;
  Target target;
  if (xQueueReceive(targets, &target, 0)) {
    for (unsigned i = 0; i < count; ++i) {
      if (strcmp(target.id, peers[i].id)) continue;
      timeval tv{};
      gettimeofday(&tv, nullptr);
      Frame hint{};
      hint.kind = Wake;
      hint.session = uint64_t(tv.tv_sec) * 1000000 + tv.tv_usec;
      // A satellite starts its normal Hello immediately. Give it time to
      // stop scanning before resuming our own scan. Retry a lost hint once.
      for (int attempt = 0; attempt < 2 && !peer; ++attempt) {
        send(peers[i], hint);
        peer = receive(f, 120);
      }
      Log.printf("[mesh] wake -> %s\n", target.id);
      break;
    }
  } else peer = receive(f, 0);
  if (!peer) return;
  if (f.kind == Probe) {
    f.kind = Pong;
    send(*peer, f);
    return;
  }
  if (f.kind != Hello || f.route >= std::size(paths)) return;
  // Keep the radio task independent of TLS and BLE. This runs between jobs.
  f.kind = Ready;
  esp_fill_random(&f.challenge, sizeof f.challenge);
  send(*peer, f);
  String body;
  if (!collect(*peer, f, Request, body)) return;
  String out;
  const char* path = paths[f.route];
  f.status = forward(peer->id, path, {body.c_str(), body.length()}, out);
  body = String();
  if (out.length() > maxBody) {
    out.clear();
    f.status = 502;
  }
  f.epoch = time(nullptr);
  const bool ok = transmit(*peer, f, Response, {out.c_str(), out.length()});
  Log.printf("[mesh] %s %s -> %d%s\n", peer->id, path, f.status, ok ? "" : " (unconfirmed)");
}
}  // namespace gw::mesh
