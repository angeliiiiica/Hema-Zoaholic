// Optional client drivers. SQLite-only builds have no PostgreSQL or MySQL
// dependency. Load the system client libraries when a URL selects a driver.
#define _DEFAULT_SOURCE
#define _POSIX_C_SOURCE 200809L
#include <curl/curl.h>
#include <dlfcn.h>
#include <limits.h>
#include <stdint.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>

#if __has_include(<postgresql/libpq-fe.h>)
#include <postgresql/libpq-fe.h>
#define ZH_POSTGRES
#endif
#if __has_include(<mariadb/mysql.h>)
#include <mariadb/mysql.h>
#define ZH_MYSQL
#endif

#define RESULT_MAX (64u * 1024u * 1024u)
#define DECLARE(fn) __typeof__(&fn) fn;
#define BIND(fn) if (!(r->fn = (__typeof__(&fn))dlsym(r->lib, #fn))) return 0;

#ifdef ZH_POSTGRES
#define PG_FUNCS(X) X(PQconnectdbParams) X(PQstatus) X(PQfinish) X(PQclear) X(PQexecParams) \
    X(PQgetlength) X(PQgetvalue) X(PQntuples) X(PQnfields) X(PQresultStatus) X(PQsetNoticeProcessor)
#endif
#ifdef ZH_MYSQL
#define MY_FUNCS(X) X(mysql_init) X(mysql_options) X(mysql_real_connect) X(mysql_close) \
    X(mysql_stmt_init) X(mysql_stmt_prepare) X(mysql_stmt_param_count) X(mysql_stmt_field_count) \
    X(mysql_stmt_bind_param) X(mysql_stmt_execute) X(mysql_stmt_bind_result) X(mysql_stmt_fetch) \
    X(mysql_stmt_fetch_column) X(mysql_stmt_close) X(mysql_get_ssl_cipher)
#endif

typedef struct {
    void *lib;
    char *result;
    size_t len;
#ifdef ZH_POSTGRES
    PGconn *pg;
    PG_FUNCS(DECLARE)
#endif
#ifdef ZH_MYSQL
    MYSQL *my;
    MY_FUNCS(DECLARE)
#endif
} Remote;

void zh_sql_close(uint64_t handle) {
    Remote *r = (Remote *)(uintptr_t)handle;
    if (!r) return;
#ifdef ZH_POSTGRES
    if (r->pg) r->PQfinish(r->pg);
#endif
#ifdef ZH_MYSQL
    if (r->my) r->mysql_close(r->my);
#endif
    if (r->lib) dlclose(r->lib);
    free(r->result);
    free(r);
}

#ifdef ZH_POSTGRES
static void ignore_notice(void *ctx, const char *msg) { (void)ctx; (void)msg; }

static int pg_connect(Remote *r, const char *url) {
    r->lib = dlopen("libpq.so.5", RTLD_NOW | RTLD_LOCAL);
    if (!r->lib) return 0;
    PG_FUNCS(BIND)
    const char *keys[] = {"sslmode", "dbname", "connect_timeout", "options", NULL};
    const char *vals[] = {"verify-full", url, "8", "-c statement_timeout=8000 -c lock_timeout=3000", NULL};
    r->pg = r->PQconnectdbParams(keys, vals, 1);
    if (!r->pg || r->PQstatus(r->pg) != CONNECTION_OK) return 0;
    r->PQsetNoticeProcessor(r->pg, ignore_notice, NULL);
    return 1;
}

static int pg_step(Remote *r, const char *sql, const char *a, size_t an, const char *b, size_t bn) {
    // Only fixed application SQL is accepted. Bound values are never part
    // of the command string. All template question marks are parameters.
    char query[8192];
    size_t used = 0;
    int count = 0;
    while (*sql) {
        if (used + 2 >= sizeof query) return 0;
        if (*sql == '?') {
            if (++count > 2) return 0;
            query[used++] = '$';
            query[used++] = '0' + count;
        } else query[used++] = *sql;
        ++sql;
    }
    query[used] = 0;
    const char *params[] = {a, b};
    int lengths[] = {(int)an, (int)bn};
    PGresult *res = r->PQexecParams(r->pg, query, count, NULL, params, lengths, NULL, 0);
    if (!res) return 0;
    ExecStatusType status = r->PQresultStatus(res);
    int ok = status == PGRES_COMMAND_OK || status == PGRES_TUPLES_OK;
    if (ok && r->PQntuples(res) && r->PQnfields(res)) {
        int n = r->PQgetlength(res, 0, 0);
        if (n < 0 || (size_t)n > RESULT_MAX) ok = 0;
        if (ok && n > 0) {
            r->result = malloc((size_t)n);
            if (!r->result) ok = 0;
            else { memcpy(r->result, r->PQgetvalue(res, 0, 0), (size_t)n); r->len = (size_t)n; }
        }
    }
    r->PQclear(res);
    return ok;
}
#endif

#ifdef ZH_MYSQL
static int my_connect(Remote *r, const char *url) {
    r->lib = dlopen("libmariadb.so.3", RTLD_NOW | RTLD_LOCAL);
    if (!r->lib) return 0;
    MY_FUNCS(BIND)
    r->my = r->mysql_init(NULL);
    if (!r->my) return 0;
    CURLU *parts = curl_url();
    if (!parts) return 0;
    int ok = 0;
    char *host = NULL, *user = NULL, *password = NULL, *base = NULL, *port = NULL, *query = NULL;
    if (curl_url_set(parts, CURLUPART_URL, url, CURLU_NON_SUPPORT_SCHEME) ||
        curl_url_get(parts, CURLUPART_HOST, &host, CURLU_URLDECODE) ||
        curl_url_get(parts, CURLUPART_USER, &user, CURLU_URLDECODE) ||
        curl_url_get(parts, CURLUPART_PATH, &base, CURLU_URLDECODE) ||
        !host[0] || !user[0] || base[0] != '/' || !base[1] || strchr(base + 1, '/')) goto done;
    if (curl_url_get(parts, CURLUPART_PASSWORD, &password, CURLU_URLDECODE) == CURLUE_NO_PASSWORD)
        password = NULL;
    curl_url_get(parts, CURLUPART_PORT, &port, 0);
    curl_url_get(parts, CURLUPART_QUERY, &query, 0);
    unsigned long number = port ? strtoul(port, NULL, 10) : 3306;
    if (number < 1 || number > 65535) goto done;
    unsigned int seconds = 8, proto = MYSQL_PROTOCOL_TCP;
    my_bool tls = 1, no = 0;
    char *save = NULL;
    if (query) {
        for (char *arg = strtok_r(query, "&", &save); arg; arg = strtok_r(NULL, "&", &save)) {
            if (!strcmp(arg, "ssl=false") || !strcmp(arg, "sslmode=disable") ||
                !strcmp(arg, "ssl_mode=DISABLED")) tls = 0;
            else if (!strcmp(arg, "ssl=true") || !strcmp(arg, "sslmode=verify-full") ||
                     !strcmp(arg, "ssl_mode=VERIFY_IDENTITY") || !strcmp(arg, "ssl_mode=REQUIRED")) tls = 1;
            else if (strcmp(arg, "charset=utf8mb4")) goto done;
        }
    }
    unsigned int local = 0;
    if (r->mysql_options(r->my, MYSQL_OPT_PROTOCOL, &proto) ||
        r->mysql_options(r->my, MYSQL_OPT_CONNECT_TIMEOUT, &seconds) ||
        r->mysql_options(r->my, MYSQL_OPT_READ_TIMEOUT, &seconds) ||
        r->mysql_options(r->my, MYSQL_OPT_WRITE_TIMEOUT, &seconds) ||
        r->mysql_options(r->my, MYSQL_OPT_LOCAL_INFILE, &local) ||
        r->mysql_options(r->my, MYSQL_OPT_RECONNECT, &no) ||
        r->mysql_options(r->my, MYSQL_SET_CHARSET_NAME, "utf8mb4") ||
        r->mysql_options(r->my, MYSQL_OPT_SSL_ENFORCE, &tls) ||
        r->mysql_options(r->my, MYSQL_OPT_SSL_VERIFY_SERVER_CERT, &tls)) goto done;
    if (tls && r->mysql_options(r->my, MYSQL_OPT_SSL_CA, "/etc/ssl/certs/ca-certificates.crt")) goto done;
    if (!r->mysql_real_connect(r->my, host, user, password, base+1, (unsigned)number, NULL, 0)) goto done;
    if (tls && !r->mysql_get_ssl_cipher(r->my)) goto done;
    ok = 1;
done:
    curl_free(host); curl_free(user); curl_free(password); curl_free(base); curl_free(port); curl_free(query);
    curl_url_cleanup(parts);
    return ok;
}

static int my_step(Remote *r, const char *sql, char *a, size_t an, char *b, size_t bn) {
    MYSQL_STMT *stmt = r->mysql_stmt_init(r->my);
    if (!stmt) return 0;
    int ok = 0;
    if (r->mysql_stmt_prepare(stmt, sql, (unsigned long)strlen(sql))) goto done;
    unsigned long count = r->mysql_stmt_param_count(stmt);
    if (count > 2) goto done;
    MYSQL_BIND bind[2] = {{0}};
    unsigned long sizes[2] = {an, bn};
    for (size_t i = 0; i < count; ++i) {
        bind[i].buffer_type = MYSQL_TYPE_STRING;
        bind[i].buffer = i ? b : a;
        bind[i].length = &sizes[i];
        bind[i].buffer_length = sizes[i];
    }
    if (count && r->mysql_stmt_bind_param(stmt, bind)) goto done;
    if (r->mysql_stmt_execute(stmt)) goto done;
    if (!r->mysql_stmt_field_count(stmt)) { ok = 1; goto done; }
    if (r->mysql_stmt_field_count(stmt) != 1) goto done;
    unsigned long n = 0;
    MYSQL_BIND col = {0};
    col.buffer_type = MYSQL_TYPE_STRING;
    col.length = &n;
    if (r->mysql_stmt_bind_result(stmt, &col)) goto done;
    int rc = r->mysql_stmt_fetch(stmt);
    if (rc == MYSQL_NO_DATA) { ok = 1; goto done; }
    if ((rc && rc != MYSQL_DATA_TRUNCATED) || n > RESULT_MAX) goto done;
    if (n) {
        col.buffer = r->result = malloc(n);
        col.buffer_length = n;
        if (!r->result || r->mysql_stmt_fetch_column(stmt, &col, 0, 0)) goto done;
        r->len = n;
    }
    ok = 1;
done:
    r->mysql_stmt_close(stmt);
    return ok;
}
#endif

static char *copy_arg(const char *s, size_t len) {
    if (len > RESULT_MAX || (len && memchr(s, 0, len))) return NULL;
    char *p = malloc(len + 1);
    if (!p) return NULL;
    if (len) memcpy(p, s, len);
    p[len] = 0;
    return p;
}

uint64_t zh_sql_open(int32_t kind, const char *dsn, size_t n) {
    if (!n || n > 8192) return 0;
    char *url = copy_arg(dsn, n);
    if (!url) return 0;
    Remote *r = calloc(1, sizeof *r);
    int ok = 0;
    (void)kind;
#ifdef ZH_POSTGRES
    if (r && kind == 1) ok = pg_connect(r, url);
#endif
#ifdef ZH_MYSQL
    if (r && kind == 2) ok = my_connect(r, url);
#endif
    free(url);
    if (!ok) { zh_sql_close((uintptr_t)r); return 0; }
    return (uintptr_t)r;
}

int64_t zh_sql_step(uint64_t handle, const char *text, size_t n,
                    const char *val1, size_t an, const char *val2, size_t bn) {
    Remote *r = (Remote *)(uintptr_t)handle;
    if (!r || !n || n > 4096) return -1;
    free(r->result);
    r->len = 0;
    r->result = NULL;
    char *sql = copy_arg(text, n), *a = copy_arg(val1, an), *b = copy_arg(val2, bn);
    int ok = 0;
    if (sql && a && b) {
#ifdef ZH_POSTGRES
        if (r->pg) ok = pg_step(r, sql, a, an, b, bn);
#endif
#ifdef ZH_MYSQL
        if (r->my) ok = my_step(r, sql, a, an, b, bn);
#endif
    }
    free(sql); free(a); free(b);
    return ok ? (int64_t)r->len : -1;
}

int32_t zh_sql_copy(uint64_t handle, void *dest, size_t n) {
    Remote *r = (Remote *)(uintptr_t)handle;
    if (!r || !r->result || n != r->len) return 0;
    memcpy(dest, r->result, n);
    free(r->result);
    r->len = 0;
    r->result = NULL;
    return 1;
}
