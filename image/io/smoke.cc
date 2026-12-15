// Validate the pinned storage library without touching a TiKV data directory.
#include "anydb_io.h"
#include <rocksdb/db.h>
#include <rocksdb/file_system.h>
#include <rocksdb/statistics.h>
#include <rocksdb/utilities/checkpoint.h>
#include <array>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <memory>
#include <stdexcept>
#include <string>

// The Rust bzip2 binding normally supplies the BZ_NO_STDIO error hook.
extern "C" void bz_internal_error(int) { std::abort(); }

namespace fs = std::filesystem;
using namespace rocksdb;

static void Check(Status s) {
  if (!s.ok()) throw std::runtime_error(s.ToString());
}
static void Require(bool ok, const char* message) {
  if (!ok) throw std::runtime_error(message);
}
static std::unique_ptr<DB> Open(const Options& opt, const std::string& path) {
  DB* db = nullptr;
  Check(DB::Open(opt, path, &db));
  return std::unique_ptr<DB>(db);
}
static std::string Key(int i) {
  return "k" + std::to_string(1000 + i);
}
static std::string Value(int i) {
  return std::string(i % 2 ? 128 : 32768, char('a' + i % 26));
}
static void Verify(DB& db, const ReadOptions& read) {
  std::unique_ptr<Iterator> it(db.NewIterator(read));
  it->SeekToFirst();
  for (int i = 0; i < 256; ++i) {
    Require(it->Valid() && it->key() == Key(i) && it->value() == Value(i),
            "forward scan mismatch");
    it->Next();
  }
  Require(!it->Valid(), "unexpected key");
  Check(it->status());
  it->SeekToLast();
  for (int i = 255; i >= 0; --i) {
    Require(it->Valid() && it->key() == Key(i) && it->value() == Value(i),
            "reverse scan mismatch");
    it->Prev();
  }
  Check(it->status());
}
static void VerifyInterruptedWait() {
  io_uring_cqe completion{};
  int waits = 0;
  int polls = 0;
  auto wait = [&](io_uring*, io_uring_cqe**) {
    return ++waits == 1 ? -EINTR : -EIO;
  };
  auto peek = [&](io_uring*, io_uring_cqe** cqe) {
    if (++polls == 1) return -EAGAIN;
    *cqe = &completion;
    return 0;
  };
  Require(anydb_io::DrainOne(nullptr, wait, peek) == &completion &&
              waits == 2 && polls == 2,
          "returned before the pending read completed");
}

static void VerifyMultiRead(const std::string& path) {
  auto filesystem = FileSystem::Default();
  int64_t ops = 0;
  filesystem->SupportedOps(ops);
  Require(!(ops & (1 << FSSupportedOps::kAsyncIO)), "unsafe iterator async I/O");
  std::string bytes(1024, 0);
  for (size_t i = 0; i < bytes.size(); ++i) bytes[i] = char(i % 251);
  std::ofstream(path, std::ios::binary).write(bytes.data(), bytes.size());
  std::unique_ptr<FSRandomAccessFile> file;
  Check(filesystem->NewRandomAccessFile(path, {}, &file, nullptr));
  // Cover the single-read shortcut and a batch larger than the ring.
  for (size_t count : {1, 2, 257}) {
    std::array<FSReadRequest, 257> req{};
    std::array<char, 257> result{};
    for (size_t i = 0; i < count; ++i) {
      req[i].offset = i * 3;
      req[i].len = 1;
      req[i].scratch = &result[i];
    }
    Check(file->MultiRead(req.data(), count, {}, nullptr));
    for (size_t i = 0; i < count; ++i) {
      Check(req[i].status);
      Require(req[i].result == Slice(&bytes[i * 3], 1), "batch read mismatch");
    }
  }
}

// Compare identical logical updates, including the space retained by old blobs.
static void MeasureWrites(Options opt, const std::string& path, bool large) {
  opt.disable_auto_compactions = true;
  opt.statistics = CreateDBStatistics();
  auto db = Open(opt, path);
  for (int i = 0; i < 256; ++i) Check(db->Put({}, Key(i), Value(i)));
  Check(db->Flush({}));
  CompactRangeOptions force;
  force.bottommost_level_compaction = BottommostLevelCompaction::kForce;
  Check(db->CompactRange(force, nullptr, nullptr));
  auto delta = [&](Tickers metric) { return opt.statistics->getAndResetTickerCount(metric); };
  delta(COMPACT_WRITE_BYTES);
  delta(FLUSH_WRITE_BYTES);
  for (int i = large ? 0 : 1; i < 256; i += 4) {
    Check(db->Put({}, Key(i), Value(i + 2)));
  }
  Check(db->Flush({}));
  Check(db->CompactRange(force, nullptr, nullptr));
  ColumnFamilyMetaData meta;
  db->GetColumnFamilyMetaData(&meta);
  for (int i = 0; i < 256; ++i) {
    std::string value;
    Check(db->Get({}, Key(i), &value));
    Require(value == Value(i % 4 == (large ? 0 : 1) ? i + 2 : i), "update mismatch");
  }
  std::printf("blob=%d gc_age=%.2f update=%s flush_bytes=%llu "
              "compact_write_bytes=%llu live_sst_and_blob_bytes=%llu\n",
              opt.enable_blob_files, opt.blob_garbage_collection_age_cutoff,
              large ? "large" : "small",
              static_cast<unsigned long long>(delta(FLUSH_WRITE_BYTES)),
              static_cast<unsigned long long>(delta(COMPACT_WRITE_BYTES)),
              static_cast<unsigned long long>(meta.size + meta.blob_file_size));
}

int main() {
  char root[] = "/tmp/anydb-io-XXXXXX";
  Require(mkdtemp(root) != nullptr, "mkdtemp");
  const auto path = std::string(root) + "/db";
  const auto copy = std::string(root) + "/copy";
  Options opt;
  opt.create_if_missing = true;
  opt.compression = kNoCompression;
  VerifyInterruptedWait();
  VerifyMultiRead(std::string(root) + "/batch");
  // Integrated BlobDB is intentionally confined to this standalone DB.
  opt.enable_blob_files = true;
  opt.min_blob_size = 16384;
  opt.enable_blob_garbage_collection = true;
  opt.blob_file_size = 64ULL << 20;
  opt.blob_compaction_readahead_size = 1ULL << 20;
  for (bool large : {false, true}) {
    auto control = opt;
    control.enable_blob_files = control.enable_blob_garbage_collection = false;
    const auto prefix = std::string(root) + (large ? "/large" : "/small");
    MeasureWrites(control, prefix + "-inline", large);
    MeasureWrites(opt, prefix + "-blob", large);
    auto gc = opt;
    gc.blob_garbage_collection_age_cutoff = 0.5;
    MeasureWrites(gc, prefix + "-gc", large);
  }
  ReadOptions read;
  read.adaptive_readahead = true;
  {
    auto db = Open(opt, path);
    for (int i = 1; i < 256; i += 2) Check(db->Put({}, Key(i), Value(i)));
    Check(db->Flush({}));
    ColumnFamilyMetaData meta;
    db->GetColumnFamilyMetaData(&meta);
    Require(meta.blob_file_count == 0, "small value stored outside SST");
    for (int i = 0; i < 256; i += 2) Check(db->Put({}, Key(i), Value(i)));
    Check(db->Flush({}));
    db->GetColumnFamilyMetaData(&meta);
    Require(meta.blob_file_count > 0, "missing blob files");
    Verify(*db, read);
    Checkpoint* raw = nullptr;
    Check(Checkpoint::Create(db.get(), &raw));
    std::unique_ptr<Checkpoint> checkpoint(raw);
    Check(checkpoint->CreateCheckpoint(copy));
    const Snapshot* snap = db->GetSnapshot();
    for (int i = 0; i < 256; i += 2) Check(db->Delete({}, Key(i)));
    Check(db->Flush({}));
    Check(db->CompactRange({}, nullptr, nullptr));
    read.snapshot = snap;
    Verify(*db, read);
    read.snapshot = nullptr;
    db->ReleaseSnapshot(snap);
    CompactRangeOptions gc;
    gc.bottommost_level_compaction = BottommostLevelCompaction::kForce;
    Check(db->CompactRange(gc, nullptr, nullptr));
  }
  opt.create_if_missing = false;
  {
    auto db = Open(opt, path);
    std::string value;
    Require(db->Get(read, Key(0), &value).IsNotFound(), "deleted key reappeared");
    Check(db->Get(read, Key(1), &value));
    Require(value == Value(1), "short value mismatch");
    ColumnFamilyMetaData meta;
    db->GetColumnFamilyMetaData(&meta);
    Require(meta.blob_file_count == 0, "obsolete blob still referenced");
  }
  opt.enable_blob_files = false;
  opt.enable_blob_garbage_collection = false;
  Verify(*Open(opt, copy), read);
  fs::remove_all(root);
  std::puts("Interrupted wait, batch reads, Blob threshold, snapshot, checkpoint, compaction and restart passed");
}
