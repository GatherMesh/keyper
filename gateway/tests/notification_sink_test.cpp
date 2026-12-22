// c++ -std=c++17 -pthread -fsanitize=undefined gateway/tests/notification_sink_test.cpp -o /tmp/keyper-notify && /tmp/keyper-notify
#include "../src/ttlock/notification_sink.h"

#include <cassert>
#include <future>
#include <memory>
#include <thread>

int main() {
  using ttlock::NotificationSink;
  std::promise<void> entered, resume;
  auto job = std::make_unique<int>(0);
  auto sink = std::make_shared<NotificationSink>([&](const uint8_t*, size_t) {
    entered.set_value();
    resume.get_future().wait();
    ++*job;
  });
  auto notify = [sink] { sink->deliver(nullptr, 0); };
  std::thread host(notify);
  entered.get_future().wait();
  auto cleanup = std::async(std::launch::async, [&] {
    sink->close();
    assert(*job == 1);
    job.reset();
    sink.reset();
  });
  resume.set_value();
  host.join();
  cleanup.get();
  // A notification from the retired client must never reach either job.
  int next = 0;
  NotificationSink replacement([&](const uint8_t*, size_t) { ++next; });
  notify();
  assert(next == 0);
  replacement.deliver(nullptr, 0);
  replacement.close();
  replacement.deliver(nullptr, 0);
  assert(next == 1);
}
