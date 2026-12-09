// Observe Git processes without wrapping execFile or changing argv.
#include <libproc.h>
#include <sys/proc_info.h>
#include <sys/time.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static double now_ms(void) {
  struct timeval t;
  gettimeofday(&t, NULL);
  return t.tv_sec * 1000.0 + t.tv_usec / 1000.0;
}

static void observe(int parent, int depth) {
  pid_t pids[128];
  int count = proc_listchildpids(parent, pids, sizeof(pids));
  for (int i = 0; i < count; i++) {
    struct proc_bsdinfo info;
    char path[PROC_PIDPATHINFO_MAXSIZE];
    int pid = pids[i];
    if (!pid || !proc_pidpath(pid, path, sizeof(path))) continue;
    if (strstr(path, "/git") || strstr(path, "/xcrun")) {
      double birth = 0;
      if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) == sizeof(info)) {
        birth = info.pbi_start_tvsec * 1000.0 + info.pbi_start_tvusec / 1000.0;
      }
      printf("%.3f %.3f %d %d %s\n", now_ms(), birth, parent, pid, path);
    }
    if (depth) observe(pid, depth - 1);
  }
}

int main(int argc, char **argv) {
  if (argc != 2) return 2;
  setlinebuf(stdout);
  for (;;) {
    FILE *file = fopen(argv[1], "r");
    int parent = 0;
    if (file) {
      fscanf(file, "%d", &parent);
      fclose(file);
    }
    if (parent > 0) {
      unlink(argv[1]);
      double end = now_ms() + 5600;
      while (now_ms() < end) {
        observe(parent, 2);
        usleep(2000);
      }
    }
    usleep(5000);
  }
}
