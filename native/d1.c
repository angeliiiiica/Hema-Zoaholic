// Dedicated, bounded HTTP connection for the optional D1 database. It never
// reuses upstream sockets, sends credentials through proxies or follows redirects.
#define _POSIX_C_SOURCE 200809L
#include <curl/curl.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    CURL *easy;
    struct curl_slist *headers;
    uint8_t *data;
    size_t len, capacity;
} D1Connection;

#define D1_LIMIT (50u * 1024u * 1024u)

static size_t d1_receive(char *src, size_t width, size_t count, void *arg) {
    D1Connection *c = arg;
    size_t n = width * count;
    if (n > D1_LIMIT - c->len) return 0;
    if (c->capacity < c->len + n) {
        size_t capacity = (c->len + n + 65535) & ~(size_t)65535;
        uint8_t *p = realloc(c->data, capacity);
        if (!p) return 0;
        c->data = p;
        c->capacity = capacity;
    }
    if (n) memcpy(c->data + c->len, src, n);
    c->len += n;
    return n;
}

void zh_d1_close(uint64_t handle) {
    D1Connection *c = (D1Connection *)(uintptr_t)handle;
    if (!c) return;
    if (c->easy) curl_easy_cleanup(c->easy);
    curl_slist_free_all(c->headers);
    free(c->data);
    free(c);
}

uint64_t zh_d1_open(const char *url, size_t un, const char *auth, size_t an, int64_t seconds) {
    if (!un || un >= 8192 || !an || an >= 8192 || seconds < 1 || seconds > 120 ||
        memchr(url, 0, un) || memchr(auth, 0, an) || memchr(auth, '\n', an) || memchr(auth, '\r', an)) return 0;
    char endpoint[8192], authorization[8192];
    memcpy(endpoint, url, un); endpoint[un] = 0;
    memcpy(authorization, auth, an); authorization[an] = 0;
    D1Connection *c = calloc(1, sizeof *c);
    if (!c) return 0;
    uint64_t handle = (uintptr_t)c;
    c->easy = curl_easy_init();
    if (!c->easy) goto fail;
    c->headers = curl_slist_append(NULL, "Content-Type: application/json");
    if (!c->headers) goto fail;
    struct curl_slist *next = curl_slist_append(c->headers, authorization);
    if (!next) goto fail;
    c->headers = next;
#define SET(name, value) if (curl_easy_setopt(c->easy, CURLOPT_##name, value) != CURLE_OK) goto fail
    SET(URL, endpoint);
    SET(HTTPHEADER, c->headers);
    SET(PROXY, "");
    SET(FOLLOWLOCATION, 0L);
    SET(DISALLOW_USERNAME_IN_URL, 1L);
    SET(NOSIGNAL, 1L);
    SET(TIMEOUT, (long)seconds);
    SET(CONNECTTIMEOUT, 8L);
    SET(SSL_VERIFYPEER, 1L);
    SET(SSL_VERIFYHOST, 2L);
    SET(ACCEPT_ENCODING, "");
    SET(WRITEFUNCTION, d1_receive);
    SET(WRITEDATA, c);
#undef SET
    return handle;
fail:
    zh_d1_close(handle);
    return 0;
}

int64_t zh_d1_post(uint64_t handle, const char *data, size_t len) {
    D1Connection *c = (D1Connection *)(uintptr_t)handle;
    if (!c || !len || len > D1_LIMIT) return -1;
    c->len = 0;
    if (curl_easy_setopt(c->easy, CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)len) != CURLE_OK ||
        curl_easy_setopt(c->easy, CURLOPT_POSTFIELDS, data) != CURLE_OK) return -1;
    CURLcode rc = curl_easy_perform(c->easy);
    curl_easy_setopt(c->easy, CURLOPT_POSTFIELDS, NULL);
    long status = 0;
    if (rc != CURLE_OK || curl_easy_getinfo(c->easy, CURLINFO_RESPONSE_CODE, &status) ||
        status != 200) return -1;
    return (int64_t)c->len;
}

int32_t zh_d1_copy(uint64_t handle, void *out, size_t len) {
    D1Connection *c = (D1Connection *)(uintptr_t)handle;
    if (!c || !len || len != c->len) return 0;
    memcpy(out, c->data, len);
    free(c->data);
    c->data = NULL;
    c->len = c->capacity = 0;
    return 1;
}
