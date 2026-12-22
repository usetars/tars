/* Notes every signal a program of the run sends through libc: when, by whom (pid, parent, group, command), to whom.
 * LD_PRELOAD. A line per process it is loaded in too ("in"), so what it does not cover is known: a static program. */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <unistd.h>
static void note(const char *how, long target, int sig) {
  int saved = errno;
  char cmd[260], line[640]; long n = 0;
  int fd = open("/proc/self/cmdline", O_RDONLY | O_CLOEXEC);
  if (fd >= 0) { n = read(fd, cmd, sizeof cmd - 1); close(fd); }
  if (n < 0) n = 0;
  for (long i = 0; i < n; i++) if (cmd[i] < 32) cmd[i] = ' ';
  cmd[n] = 0;
  struct timeval t; gettimeofday(&t, NULL);
  int len = snprintf(line, sizeof line, "%ld.%03ld %s target %ld signal %d from pid %d ppid %d pgid %d uid %d: %s\n",
    (long)t.tv_sec, (long)t.tv_usec / 1000, how, target, sig, getpid(), getppid(), getpgrp(), getuid(), cmd);
  if (len > (int)sizeof line) len = sizeof line;
  fd = open(KILLSPY_LOG, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0644);
  if (fd >= 0) { if (write(fd, line, len) < 0) {} close(fd); }
  errno = saved;
}
__attribute__((constructor)) static void loaded(void) { note("in", 0, 0); }
int kill(pid_t pid, int sig) {
  if (sig) note("kill", pid, sig);
  return syscall(SYS_kill, pid, sig);
}
int killpg(pid_t group, int sig) {
  if (sig) note("killpg", group, sig);
  if (group < 0) { errno = EINVAL; return -1; }
  return syscall(SYS_kill, -group, sig);
}
long syscall(long number, ...) {
  static long (*real)(long, ...);
  if (!real) real = (long (*)(long, ...))dlsym(RTLD_NEXT, "syscall");
  va_list v; long a[6]; va_start(v, number);
  for (int i = 0; i < 6; i++) a[i] = va_arg(v, long);
  va_end(v);
  static __thread int inside;
  if (!inside && number == SYS_pidfd_send_signal && a[1]) { inside = 1; note("pidfd", a[0], (int)a[1]); inside = 0; }
  return real(number, a[0], a[1], a[2], a[3], a[4], a[5]);
}
