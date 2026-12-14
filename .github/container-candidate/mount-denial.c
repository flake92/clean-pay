#define _GNU_SOURCE
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/mount.h>
#include <unistd.h>

/* CI only: actively retain the original negative mount probe in the same
 * read-only, cap-drop ALL container, without shipping a shell or fixture. */
int main(void) {
    char dir[] = "/tmp/cleanpay-mount-probe-XXXXXX";
    if (!mkdtemp(dir)) { perror("mkdtemp"); return 1; }
    errno = 0;
    int success = mount("tmpfs", dir, "tmpfs", MS_NOSUID|MS_NODEV|MS_NOEXEC, "size=4096");
    int why = errno;
    if (success == 0) {
        fputs("capability-dropped runtime unexpectedly mounted tmpfs\n", stderr);
        if (umount(dir) != 0) perror("umount");
        if (rmdir(dir) != 0) perror("rmdir");
        return 1;
    }
    if (rmdir(dir) != 0) { perror("rmdir"); return 1; }
    if (why != EPERM && why != EACCES) {
        errno = why;
        perror("mount not rejected by permission denial");
        return 1;
    }
    puts("mount denied with EPERM/EACCES");
    return 0;
}
