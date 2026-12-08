#include "bridge.h"
#include <stdatomic.h>
static _Atomic(protect_callback) protect_fn;
static _Atomic(resolve_callback) resolve_fn;
void sparkle_set_callbacks(protect_callback protect, resolve_callback resolve) {
    atomic_store(&protect_fn, protect);
    atomic_store(&resolve_fn, resolve);
}
int sparkle_protect(int fd) {
    protect_callback fn = atomic_load(&protect_fn);
    return fn ? fn(fd) : 1;
}
char *sparkle_resolve(int protocol, const char *source, const char *target) {
    resolve_callback fn = atomic_load(&resolve_fn);
    return fn ? fn(protocol, source, target) : NULL;
}
