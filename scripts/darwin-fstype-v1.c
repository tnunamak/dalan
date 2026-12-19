// Darwin filesystem observation protocol v1. No path is received or returned.
// Invoke only under a verified launcher with an existing read-only directory as fd 3.
#include <fcntl.h>
#include <stdio.h>
#include <sys/mount.h>
#include <sys/stat.h>

int main(int argc, char **argv)
{
    (void)argv;
    const int fd = 3;
    if (argc != 1)
        return 2;
    const int flags = fcntl(fd, F_GETFL);
    struct stat dir;
    struct statfs fs;
    if (flags < 0 || (flags & O_ACCMODE) != O_RDONLY ||
        fstat(fd, &dir) != 0 || !S_ISDIR(dir.st_mode) || fstatfs(fd, &fs) != 0)
        return 1;

    size_t len = 0;
    while (len < sizeof fs.f_fstypename && fs.f_fstypename[len] != '\0') {
        const unsigned char c = (unsigned char)fs.f_fstypename[len++];
        if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_'))
            return 1;
    }
    if (len == 0 || len > 31 || len == sizeof fs.f_fstypename)
        return 1;
    if (printf("{\"version\":1,\"type\":\"%.*s\",\"local\":%s}\n",
               (int)len, fs.f_fstypename, (fs.f_flags & MNT_LOCAL) ? "true" : "false") < 0)
        return 1;
    return fflush(stdout) == 0 ? 0 : 1;
}
