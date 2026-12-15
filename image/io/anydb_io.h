#pragma once

#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <liburing.h>
#include <unistd.h>

namespace anydb_io {
// A submitted READV owns the caller's buffer until its CQE arrives.
// If the wait syscall fails, drain the mapped completion queue in this thread.
template <class Wait, class Peek>
inline io_uring_cqe* DrainOne(io_uring* ring, Wait wait, Peek peek) {
  io_uring_cqe* cqe = nullptr;
  int rc;
  do {
    rc = wait(ring, &cqe);
  } while (rc == -EINTR);
  if (rc != 0) {
    std::fprintf(stderr, "TiKV io_uring wait failed (rc=%d), draining CQ\n", rc);
    while (peek(ring, &cqe) != 0) usleep(1000);
  }
  return cqe;
}

inline io_uring_cqe* WaitOne(io_uring* ring) {
  return DrainOne(ring, io_uring_wait_cqe, io_uring_peek_cqe);
}

// Probe the same opcode as MultiRead. A container may deny setup or submission.
inline int ProbeRead(io_uring* ring, int fd) {
  char value = 1;
  iovec buf{&value, 1};
  auto* sqe = io_uring_get_sqe(ring);
  if (!sqe) return -EAGAIN;
  io_uring_prep_readv(sqe, fd, &buf, 1, 0);
  int rc = io_uring_submit(ring);
  if (rc != 1) return rc < 0 ? rc : -EIO;
  auto* cqe = WaitOne(ring);
  const int result = cqe->res;
  io_uring_cqe_seen(ring, cqe);
  if (result < 0) return result;
  return result == 1 && value == 0 ? 0 : -EIO;
}

inline bool ProbeRing() {
  const char* request = std::getenv("ANYDB_TIKV_IO_URING");
  if (!request || std::strcmp(request, "1") != 0) return false;
  io_uring ring{};
  int rc = io_uring_queue_init(256, &ring, 0);
  if (rc == 0) {
    const int fd = open("/dev/zero", O_RDONLY | O_CLOEXEC);
    rc = fd < 0 ? -errno : ProbeRead(&ring, fd);
    io_uring_queue_exit(&ring);
    if (fd >= 0) close(fd);
  }
  std::fprintf(stderr, "TiKV io_uring probe: %s (rc=%d)\n",
               rc == 0 ? "enabled" : "synchronous fallback", rc);
  return rc == 0;
}

inline bool RingEnabled() {
  static const bool enabled = ProbeRing();
  return enabled;
}
}  // namespace anydb_io
