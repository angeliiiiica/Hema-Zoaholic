// Platform implementations only. Credentials use the legacy wire format.
#include <stdint.h>
#include <stddef.h>
#include <limits.h>

#ifdef __APPLE__
#include <CommonCrypto/CommonHMAC.h>
#include <CommonCrypto/CommonKeyDerivation.h>
#include <stdlib.h>
#else
#include <openssl/hmac.h>
#include <openssl/rand.h>
#include <openssl/evp.h>
#endif

int32_t zh_random(uint8_t *out, size_t len) {
    if (len > INT_MAX) return 0;
#ifdef __APPLE__
    arc4random_buf(out, len);
    return 1;
#else
    return RAND_bytes(out, (int)len) == 1;
#endif
}

int32_t zh_hmac(const uint8_t *key, size_t key_len,
                const uint8_t *input, size_t input_len,
                uint8_t *out, size_t len) {
    if (len != 32 || key_len == 0 || key_len > INT_MAX) return 0;
#ifdef __APPLE__
    CCHmac(kCCHmacAlgSHA256, key, key_len, input, input_len, out);
    return 1;
#else
    unsigned n = 0;
    return HMAC(EVP_sha256(), key, (int)key_len, input, input_len, out, &n) && n == len;
#endif
}

int32_t zh_derive(const uint8_t *pass, size_t pass_len, const uint8_t *salt,
                  size_t salt_len, uint32_t iters, uint8_t *out, size_t len) {
    if (len != 32 || salt_len == 0 || salt_len > INT_MAX || pass_len > INT_MAX ||
        iters < 1 || iters > 2000000) return 0;
#ifdef __APPLE__
    return CCKeyDerivationPBKDF(kCCPBKDF2, (const char *)pass, pass_len,
                                 salt, salt_len, kCCPRFHmacAlgSHA256,
                                 iters, out, len) == 0;
#else
    return PKCS5_PBKDF2_HMAC((const char *)pass, (int)pass_len, salt, (int)salt_len,
                             (int)iters, EVP_sha256(), (int)len, out) == 1;
#endif
}

int32_t zh_equal(const uint8_t *a, size_t an, const uint8_t *b, size_t bn) {
    if (an == 0 || an != bn) return 0;
    volatile unsigned difference = 0;
    for (size_t i = 0; i < an; ++i) difference |= a[i] ^ b[i];
    return difference == 0;
}
