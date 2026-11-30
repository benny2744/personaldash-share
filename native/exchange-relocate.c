#define _GNU_SOURCE
#include <sys/types.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <linux/fs.h>

static int fail(void) {
  switch (errno) {
    case ENOENT: return 2;
    case EEXIST: case ENOTEMPTY: return 3;
    case EACCES: case EPERM: case ELOOP: return 4;
    case EINVAL: case ENOTDIR: case EISDIR: return 5;
    default: return 6;
  }
}
static int valid(const char *p) {
  if (!p || !*p || strlen(p) > 4096) return 0;
  const char *s = p;
  while (*s) {
    const char *e = strchr(s, '/'); size_t n = e ? (size_t)(e-s) : strlen(s);
    if (!n || n > 255 || *s == '.') return 0;
    for (size_t i=0; i<n; i++) if ((unsigned char)s[i] < 32 || (unsigned char)s[i] == 127 || s[i] == '\\') return 0;
    if (!e) break;
    s = e+1; if (!*s) return 0;
  }
  return 1;
}
static int workflow(const char *s) {
  return (!strncmp(s, "inbox/", 6) || !strncmp(s, "outputs/", 8));
}
/* Open every path component with O_NOFOLLOW, including the trusted root. */
static int walk(int fd, char *p) {
  char *save = NULL;
  for (char *part = strtok_r(p, "/", &save); part; part = strtok_r(NULL, "/", &save)) {
    int next = openat(fd, part, O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
    if (next < 0) { int e = errno; close(fd); errno = e; return -1; }
    close(fd); fd = next;
  }
  return fd;
}
static int parent(int root, char *p, char **name) {
  char *slash = strrchr(p, '/');
  if (!slash) { errno = EINVAL; return -1; }
  *slash = 0; *name = slash+1;
  int fd = dup(root); if (fd < 0) return -1;
  return walk(fd, p);
}
int main(int argc, char **argv) {
  if (argc != 4 || argv[1][0] != '/' || strstr(argv[1], "/../") || strstr(argv[1], "/./") || !valid(argv[2]) || !valid(argv[3]) || !workflow(argv[2]) || !workflow(argv[3]) || !strcmp(argv[2], argv[3]) || (!strncmp(argv[3], argv[2], strlen(argv[2])) && argv[3][strlen(argv[2])] == '/')) return 5;
  char *rootpath = strdup(argv[1]+1), *src = strdup(argv[2]), *dst = strdup(argv[3]);
  if (!rootpath || !src || !dst) return 6;
  int root = open("/", O_RDONLY|O_DIRECTORY|O_CLOEXEC);
  if (root < 0) return fail();
  root = walk(root, rootpath); if (root < 0) return fail();
  char *srcname, *dstname;
  int sfd = parent(root, src, &srcname); if (sfd < 0) return fail();
  int dfd = parent(root, dst, &dstname); if (dfd < 0) return fail();
  struct stat st;
  if (fstatat(sfd, srcname, &st, AT_SYMLINK_NOFOLLOW) < 0) return fail();
  if (!S_ISREG(st.st_mode) && !S_ISDIR(st.st_mode)) return 5;
  if (syscall(SYS_renameat2, sfd, srcname, dfd, dstname, RENAME_NOREPLACE) < 0) return fail();
  return 0;
}
