// A single-owner prepared-statement adapter. SQL and schema live in Blood.
#define _DARWIN_C_SOURCE
#define _DEFAULT_SOURCE
#define _POSIX_C_SOURCE 200809L
#include <sqlite3.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <limits.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

typedef struct {
    sqlite3 *db;
    int lock;
    sqlite3_stmt *row;
} Store;

static void clear_row(Store *s) {
    sqlite3_finalize(s->row);
    s->row = NULL;
}

void zh_db_close(uint64_t handle) {
    Store *s = (Store *)(uintptr_t)handle;
    if (!s) return;
    clear_row(s);
    if (s->db) sqlite3_close_v2(s->db);
    if (s->lock >= 0) close(s->lock);
    free(s);
}

uint64_t zh_db_open(const uint8_t *path, size_t n, int32_t readonly) {
    if (!n || n >= PATH_MAX || memchr(path, 0, n)) return 0;
    char name[PATH_MAX];
    memcpy(name, path, n);
    name[n] = 0;
    // Resolve parent directories only. On macOS the system temporary
    // directory begins with a symlink (/var); keep NOFOLLOW on the file.
    char *slash = strrchr(name, '/');
    if (slash && slash != name) {
        char parent[PATH_MAX];
        *slash = 0;
        if (!realpath(name, parent)) return 0;
        size_t size = strlen(parent);
        size_t tail = strlen(slash + 1);
        if (!tail || size + tail + 2 > sizeof name) return 0;
        memmove(name + size + 1, slash + 1, tail + 1);
        memcpy(name, parent, size);
        name[size] = '/';
        n = size + tail + 1;
    }
    Store *s = calloc(1, sizeof *s);
    if (!s) return 0;
    uint64_t handle = (uint64_t)(uintptr_t)s;
    s->lock = -1;
    // Routing and admission state have one writer. Reject a second process
    // before it can replace a newer snapshot with stale in-memory state.
    if (!readonly && strcmp(name, ":memory:")) {
        // Darwin's flock and POSIX locks interact on the same file. SQLite
        // needs its own locks, so reserve a separate process lock inode.
        if (n + sizeof ".lock" > sizeof name) goto fail;
        memcpy(name + n, ".lock", sizeof ".lock");
        s->lock = open(name, O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0600);
        name[n] = 0;
        struct stat st;
        if (s->lock < 0 || fstat(s->lock, &st) || !S_ISREG(st.st_mode) ||
            flock(s->lock, LOCK_EX | LOCK_NB)) goto fail;
        int file = open(name, O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0600);
        if (file < 0) goto fail;
        int valid = fstat(file, &st) == 0 && S_ISREG(st.st_mode) &&
                    st.st_nlink == 1 && fchmod(file, 0600) == 0;
        close(file);
        if (!valid) goto fail;
    }
    int flags = readonly ? SQLITE_OPEN_READONLY : (SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE);
#ifdef SQLITE_OPEN_NOFOLLOW
    flags |= SQLITE_OPEN_NOFOLLOW;
#endif
    if (sqlite3_open_v2(name, &s->db, flags, NULL) != SQLITE_OK) goto fail;
    sqlite3_busy_timeout(s->db, 3000);
    sqlite3_limit(s->db, SQLITE_LIMIT_LENGTH, 64 * 1024 * 1024);
#ifdef SQLITE_DBCONFIG_DEFENSIVE
    sqlite3_db_config(s->db, SQLITE_DBCONFIG_DEFENSIVE, 1, NULL);
#endif
#ifdef SQLITE_DBCONFIG_TRUSTED_SCHEMA
    sqlite3_db_config(s->db, SQLITE_DBCONFIG_TRUSTED_SCHEMA, 0, NULL);
#endif
    return handle;
fail:
    zh_db_close(handle);
    return 0;
}

// Execute one statement with up to three bound parameters. Keep the first
// column alive until copied. A negative result always means a database error.
int64_t zh_db_step(uint64_t handle, const char *sql, size_t len,
                   const char *a, size_t an, const char *b, size_t bn,
                   const char *c, size_t cn) {
    Store *s = (Store *)(uintptr_t)handle;
    if (!s || !len || len >= INT_MAX) return -1;
    clear_row(s);
    if (sqlite3_prepare_v2(s->db, sql, (int)len, &s->row, NULL) != SQLITE_OK || !s->row)
        goto fail;
    const char *values[3] = {a, b, c};
    const size_t sizes[3] = {an, bn, cn};
    int count = sqlite3_bind_parameter_count(s->row);
    if (count > 3) goto fail;
    for (int i = 0; i < count; ++i) {
        if (sizes[i] > INT_MAX ||
            sqlite3_bind_text(s->row, i+1, sizes[i] ? values[i] : "", (int)sizes[i],
                              SQLITE_TRANSIENT) != SQLITE_OK) goto fail;
    }
    int rc = sqlite3_step(s->row);
    if (rc == SQLITE_ROW) {
        int n = sqlite3_column_bytes(s->row, 0);
        if (n > 0) return n;
        if (sqlite3_errcode(s->db) == SQLITE_NOMEM) goto fail;
    } else if (rc != SQLITE_DONE) goto fail;
    clear_row(s);
    return 0;
fail:
    clear_row(s);
    return -1;
}

int32_t zh_db_copy(uint64_t handle, uint8_t *out, size_t len) {
    Store *s = (Store *)(uintptr_t)handle;
    if (!s || !s->row) return 0;
    const unsigned char *text = sqlite3_column_text(s->row, 0);
    int ok = text && len == (size_t)sqlite3_column_bytes(s->row, 0);
    if (ok) memcpy(out, text, len);
    clear_row(s);
    return ok;
}
