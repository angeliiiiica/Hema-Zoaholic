// Non-blocking libcurl bridge. Blood owns HTTP parsing, routing, deadlines,
// request state, stream conversion, output buffering and client sockets.
#define _DARWIN_C_SOURCE
#define _DEFAULT_SOURCE
#define _POSIX_C_SOURCE 200809L
#include <curl/curl.h>
#include <arpa/inet.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

#define WINDOW (256u * 1024u)
#define MAX_HEADERS (64u * 1024u)
#define MAX_POLL 1025

typedef struct Transfer {
    CURL *easy;
    struct curl_slist *headers;
    unsigned char *pending;
    size_t size, capacity, head_len;
    unsigned char *head;
    int paused, done, result, restricted, complete_head;
    int tunnel, watch;
    struct Transfer *next;
} Transfer;

static CURLM *pool;
static Transfer *tunnels;
static volatile sig_atomic_t stopped;
static void stop_server(int sig) { (void)sig; stopped = 1; }

int32_t zh_io_open(void) {
    if (pool || curl_global_init(CURL_GLOBAL_DEFAULT) != CURLE_OK) return 0;
    pool = curl_multi_init();
    if (!pool) { curl_global_cleanup(); return 0; }
    curl_multi_setopt(pool, CURLMOPT_MAXCONNECTS, 128L);
    stopped = 0;
    signal(SIGPIPE, SIG_IGN);
    signal(SIGTERM, stop_server);
    signal(SIGINT, stop_server);
    umask(0077);
    return 1;
}

void zh_io_close(void) {
    if (pool) curl_multi_cleanup(pool);
    pool = NULL;
    curl_global_cleanup();
}

int32_t zh_peer(int32_t fd, uint8_t *out, size_t cap) {
    struct sockaddr_storage ss;
    socklen_t n = sizeof ss;
    if (getpeername(fd, (struct sockaddr *)&ss, &n)) return 0;
    int enabled = 1;
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &enabled, sizeof enabled);
    const void *address;
    int family = ss.ss_family;
    if (family == AF_INET) address = &((struct sockaddr_in *)&ss)->sin_addr;
    else if (family == AF_INET6) {
        const struct in6_addr *v6 = &((struct sockaddr_in6 *)&ss)->sin6_addr;
        if (IN6_IS_ADDR_V4MAPPED(v6)) { family = AF_INET; address = v6->s6_addr + 12; }
        else address = v6;
    } else return 0;
    if (!inet_ntop(family, address, (char *)out, (socklen_t)cap)) return 0;
    return (int32_t)strlen((char *)out);
}

static int permitted_v4(uint32_t ip, int restricted) {
    if ((ip >> 16) == 0xa9fe || ip == 0 || (ip >> 24) >= 224) return 0;
    if (!restricted) return 1;
    return (ip >> 24) != 0 && (ip >> 24) != 10 && (ip >> 24) != 127 &&
           (ip >> 22) != 0x191 && (ip >> 20) != 0xac1 &&
           (ip >> 16) != 0xc0a8 && (ip >> 16) != 0xc000 &&
           (ip >> 17) != 0x6309 && (ip >> 8) != 0xc63364 &&
           (ip >> 8) != 0xcb0071 && (ip >> 8) != 0xc05863;
}

// Filtering the resolved sockaddr at socket creation also covers DNS changes.
// Restricted probes do not reuse existing connections or inherit proxies.
static curl_socket_t open_socket(void *arg, curlsocktype purpose, struct curl_sockaddr *endpoint) {
    Transfer *t = arg;
    if (purpose != CURLSOCKTYPE_IPCXN) return CURL_SOCKET_BAD;
    if (endpoint->family == AF_INET) {
        const struct sockaddr_in *v4 = (const struct sockaddr_in *)&endpoint->addr;
        if (!permitted_v4(ntohl(v4->sin_addr.s_addr), t->restricted)) return CURL_SOCKET_BAD;
    } else if (endpoint->family == AF_INET6) {
        const struct in6_addr *ip = &((const struct sockaddr_in6 *)&endpoint->addr)->sin6_addr;
        if (IN6_IS_ADDR_V4MAPPED(ip)) {
            uint32_t v4;
            memcpy(&v4, ip->s6_addr + 12, 4);
            if (!permitted_v4(ntohl(v4), t->restricted)) return CURL_SOCKET_BAD;
        } else {
            if (IN6_IS_ADDR_LINKLOCAL(ip) || IN6_IS_ADDR_MULTICAST(ip) || IN6_IS_ADDR_UNSPECIFIED(ip))
                return CURL_SOCKET_BAD;
            if (t->restricted && ((ip->s6_addr[0] & 0xe0) != 0x20 ||
                (ip->s6_addr[0] == 0x20 && (ip->s6_addr[1] == 0x02 ||
                 (ip->s6_addr[1] == 1 && ip->s6_addr[2] == 0)))))
                return CURL_SOCKET_BAD;
        }
    } else return CURL_SOCKET_BAD;
    return socket(endpoint->family, endpoint->socktype, endpoint->protocol);
}

static size_t on_body(char *buf, size_t len, size_t count, void *arg) {
    Transfer *t = arg;
    const size_t n = len * count;
    if (n > WINDOW) return 0;
    if (t->size + n > WINDOW) { t->paused = 1; return CURL_WRITEFUNC_PAUSE; }
    if (t->size + n > t->capacity) {
        size_t capacity = (t->size + n + 16383) & ~(size_t)16383;
        unsigned char *p = realloc(t->pending, capacity);
        if (!p) return 0;
        t->pending = p;
        t->capacity = capacity;
    }
    if (n) memcpy(t->pending + t->size, buf, n);
    t->size += n;
    return n;
}

static size_t on_head(char *buf, size_t len, size_t count, void *arg) {
    Transfer *t = arg;
    const size_t n = len * count;
    if (n >= 5 && !memcmp(buf, "HTTP/", 5)) { t->head_len = 0; t->complete_head = 0; }
    if (t->complete_head) return n; // no trailers
    if (n > MAX_HEADERS - t->head_len) return 0;
    if (!t->head) t->head = malloc(MAX_HEADERS);
    if (!t->head) return 0;
    memcpy(t->head + t->head_len, buf, n);
    t->head_len += n;
    if ((n == 2 && !memcmp(buf, "\r\n", 2)) || (n == 1 && *buf == '\n'))
        t->complete_head = 1;
    return n;
}

void zh_drop(uint64_t raw) {
    Transfer *t = (Transfer *)(uintptr_t)raw;
    if (!t) return;
    if (t->tunnel) {
        Transfer **link = &tunnels;
        while (*link && *link != t) link = &(*link)->next;
        if (*link) *link = t->next;
    }
    if (t->easy) {
        curl_multi_remove_handle(pool, t->easy);
        curl_easy_cleanup(t->easy);
    }
    curl_slist_free_all(t->headers);
    free(t->pending);
    free(t->head);
    free(t);
}

static char *string_copy(const char *s, size_t n) {
    if (n > MAX_HEADERS || (n && (!s || memchr(s, 0, n)))) return NULL;
    char *result = malloc(n + 1);
    if (result) {
        if (n) memcpy(result, s, n);
        result[n] = 0;
    }
    return result;
}

static int append_header(Transfer *t, const char *line) {
    struct curl_slist *next = curl_slist_append(t->headers, line);
    if (!next) return 0;
    t->headers = next;
    return 1;
}

uint64_t zh_start(const char *url, size_t un, const char *method, size_t mn,
                  const char *headers, size_t hn, const char *proxy, size_t pn,
                  const uint8_t *body, size_t bn, int64_t timeout_ms, int32_t restricted,
                  const char *region, size_t rn, const char *credentials, size_t cn,
                  int32_t tunnel) {
    if (!pool || !un || !mn || timeout_ms < 1 || timeout_ms > 86400000 ||
        (restricted && pn) || bn > 128u * 1024u * 1024u) return 0;
    Transfer *t = calloc(1, sizeof *t);
    if (!t) return 0;
    const uint64_t handle = (uint64_t)(uintptr_t)t;
    t->restricted = restricted;
    t->easy = curl_easy_init();
    char *u = string_copy(url, un), *m = string_copy(method, mn);
    char *h = string_copy(headers, hn), *p = string_copy(proxy, pn);
    char *r = string_copy(region, rn), *creds = string_copy(credentials, cn);
    if (!t->easy || !u || !m || !h || !p || !r || !creds) goto fail;
    if (strncasecmp(u, "https://", 8) && strncasecmp(u, "http://", 7)) goto fail;
    if (strcmp(m, "GET") && strcmp(m, "POST") && strcmp(m, "PUT") &&
        strcmp(m, "DELETE") && strcmp(m, "PATCH")) goto fail;
    char *save = NULL;
    for (char *line = strtok_r(h, "\n", &save); line; line = strtok_r(NULL, "\n", &save)) {
        if (strchr(line, '\r') || !strchr(line, ':') || !append_header(t, line)) goto fail;
    }
    if (!append_header(t, "Expect:")) goto fail;
#define SET(name, value) if (curl_easy_setopt(t->easy, CURLOPT_##name, value) != CURLE_OK) goto fail
    SET(URL, u);
    if (rn || cn) {
#if LIBCURL_VERSION_NUM >= 0x074b00
        char sigv4[96];
        if (!rn || rn > 63 || !cn || strspn(r, "abcdefghijklmnopqrstuvwxyz0123456789-") != rn)
            goto fail;
        snprintf(sigv4, sizeof sigv4, "aws:amz:%s:bedrock", r);
        SET(AWS_SIGV4, sigv4);
        SET(USERPWD, creds);
#else
        goto fail;
#endif
    }
    SET(CUSTOMREQUEST, m);
    SET(HTTPHEADER, t->headers);
    SET(PROXY, p);
    // An explicit channel proxy takes precedence over host NO_PROXY.
    if (pn) { SET(NOPROXY, ""); }
    SET(NOSIGNAL, 1L);
    SET(DISALLOW_USERNAME_IN_URL, 1L);
    SET(FOLLOWLOCATION, 0L);
    SET(SUPPRESS_CONNECT_HEADERS, 1L);
    SET(SSL_VERIFYPEER, 1L);
    SET(SSL_VERIFYHOST, 2L);
    if (tunnel) {
        // Establish and verify the origin connection only. Blood performs
        // the HTTP/1.1 upgrade and masks each WebSocket frame. In particular
        // no provider authentication header is sent on a proxy CONNECT.
        if (hn || bn || rn || cn || strcmp(m, "GET")) goto fail;
        SET(HTTP_VERSION, (long)CURL_HTTP_VERSION_1_1);
        SET(CONNECT_ONLY, 1L);
        if (pn) SET(HTTPPROXYTUNNEL, 1L);
    }
    SET(TIMEOUT_MS, (long)timeout_ms);
    SET(CONNECTTIMEOUT_MS, timeout_ms < 15000 ? (long)timeout_ms : 15000L);
    SET(ACCEPT_ENCODING, "");
    SET(TCP_KEEPALIVE, 1L);
    SET(OPENSOCKETFUNCTION, open_socket);
    SET(OPENSOCKETDATA, t);
    SET(PRIVATE, t);
    SET(WRITEFUNCTION, on_body);
    SET(WRITEDATA, t);
    SET(HEADERFUNCTION, on_head);
    SET(HEADERDATA, t);
    if (restricted) {
        SET(FRESH_CONNECT, 1L);
        SET(FORBID_REUSE, 1L);
    }
    if (bn || !strcmp(m, "POST") || !strcmp(m, "PUT") || !strcmp(m, "PATCH")) {
        SET(POSTFIELDSIZE_LARGE, (curl_off_t)bn);
        SET(COPYPOSTFIELDS, bn ? (const char *)body : "");
    }
#undef SET
    if (curl_multi_add_handle(pool, t->easy) != CURLM_OK) goto fail;
    if (tunnel) {
        t->tunnel = 1;
        t->next = tunnels;
        tunnels = t;
    }
    free(u); free(m); free(h); free(p); free(r); free(creds);
    return handle;
fail:
    free(u); free(m); free(h); free(p); free(r); free(creds);
    zh_drop(handle);
    return 0;
}

// Keep CONNECT_ONLY easy handles in the multi handle for the lifetime of
// the connection. Never read the descriptor directly: curl still owns TLS.
// A zero result means EAGAIN, a negative result means EOF or a fatal error.
int64_t zh_tunnel_send(uint64_t raw, const uint8_t *data, size_t size) {
    Transfer *t = (Transfer *)(uintptr_t)raw;
    if (!t || !t->tunnel || !t->done || t->result || !size) return -1;
    size_t n = 0;
    size_t limit = size > WINDOW ? WINDOW : size;
    CURLcode rc = curl_easy_send(t->easy, data, limit, &n);
    if (rc != CURLE_OK && rc != CURLE_AGAIN) return -1;
    if (n < size) t->watch |= CURL_WAIT_POLLOUT;
    return (int64_t)n;
}

int64_t zh_tunnel_recv(uint64_t raw, uint8_t *data, size_t size) {
    Transfer *t = (Transfer *)(uintptr_t)raw;
    if (!t || !t->tunnel || !t->done || t->result || !size) return -1;
    size_t n = 0;
    CURLcode rc = curl_easy_recv(t->easy, data, size, &n);
    if (rc != CURLE_OK && rc != CURLE_AGAIN) return -1;
    if (!n && rc == CURLE_OK) return -1;
    t->watch |= CURL_WAIT_POLLIN;
    return (int64_t)n;
}

int32_t zh_wait(const int32_t *fds, size_t count, int32_t *modes, size_t size, int32_t ms) {
    if (stopped) return 1;
    if (count > MAX_POLL || size != count || ms < 0) return -1;
    struct curl_waitfd extra[MAX_POLL * 2];
    for (size_t i = 0; i < count; ++i) {
        extra[i].fd = modes[i] ? fds[i] : CURL_SOCKET_BAD;
        extra[i].events = modes[i] == 2 ? CURL_WAIT_POLLOUT : CURL_WAIT_POLLIN;
        extra[i].revents = 0;
    }
    // One-shot interests. Backpressured clients stop driving their
    // upstream and therefore do not cause a busy loop on unread sockets.
    size_t total = count;
    for (Transfer *t = tunnels; t; t = t->next) {
        if (!t->watch) continue;
        curl_socket_t fd = CURL_SOCKET_BAD;
        if (total < MAX_POLL * 2 &&
            curl_easy_getinfo(t->easy, CURLINFO_ACTIVESOCKET, &fd) == CURLE_OK &&
            fd != CURL_SOCKET_BAD) {
            extra[total++] = (struct curl_waitfd){ fd, (short)t->watch, 0 };
        }
        t->watch = 0;
    }
    int events, active;
    if (curl_multi_poll(pool, extra, (unsigned)total, ms, &events) != CURLM_OK) return -1;
    for (size_t i = 0; i < count; ++i) modes[i] = extra[i].revents != 0;
    if (curl_multi_perform(pool, &active) != CURLM_OK) return -1;
    CURLMsg *msg;
    int left;
    while ((msg = curl_multi_info_read(pool, &left))) {
        if (msg->msg != CURLMSG_DONE) continue;
        Transfer *t = NULL;
        if (curl_easy_getinfo(msg->easy_handle, CURLINFO_PRIVATE, &t) == CURLE_OK && t) {
            t->done = 1;
            t->result = msg->data.result;
        }
    }
    return stopped ? 1 : 0;
}

int32_t zh_status(uint64_t raw) {
    Transfer *t = (Transfer *)(uintptr_t)raw;
    long code = 0;
    if (t->complete_head) curl_easy_getinfo(t->easy, CURLINFO_RESPONSE_CODE, &code);
    return code >= 200 && code <= 599 ? (int32_t)code : 0;
}

int32_t zh_result(uint64_t raw) {
    Transfer *t = (Transfer *)(uintptr_t)raw;
    return t->done && !t->size ? t->result : -1;
}

uint64_t zh_pending(uint64_t raw, int32_t head) {
    Transfer *t = (Transfer *)(uintptr_t)raw;
    return head ? t->head_len : t->size;
}

int32_t zh_read(uint64_t raw, int32_t head, uint8_t *out, size_t n) {
    Transfer *t = (Transfer *)(uintptr_t)raw;
    if (!n || n > (head ? t->head_len : t->size)) return 0;
    memcpy(out, head ? t->head : t->pending, n);
    if (!head) {
        t->size -= n;
        if (t->size) memmove(t->pending, t->pending + n, t->size);
        if (t->paused && t->size < WINDOW/2) {
            t->paused = 0;
            if (curl_easy_pause(t->easy, CURLPAUSE_CONT) != CURLE_OK) return 0;
        }
    }
    return 1;
}
