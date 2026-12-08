#pragma once
#include <stdlib.h>
#ifdef __cplusplus
extern "C" {
#endif
typedef int (*protect_callback)(int);
typedef char *(*resolve_callback)(int, const char *, const char *);
void sparkle_set_callbacks(protect_callback protect, resolve_callback resolve);
int sparkle_protect(int fd);
char *sparkle_resolve(int protocol, const char *source, const char *target);
#ifdef __cplusplus
}
#endif
