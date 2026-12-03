// WorkLite.app launcher: runs inside the user's Aqua session so every WorkLite
// process inherits it (screen capture, GUI automation). Services are started by
// `upgrade-runner.mjs start`, which keeps current.json and process-group ownership
// consistent; the launcher stays alive as the app process that owns the session.
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

#ifndef WORKLITE_ROOT
#error "WORKLITE_ROOT is required"
#endif
#ifndef WORKLITE_NODE
#error "WORKLITE_NODE is required"
#endif

extern char **environ;

static volatile sig_atomic_t terminate = 0;
static void on_signal(int sig) { (void)sig; terminate = 1; }

static void make_dir(const char *path) { mkdir(path, 0700); }

static int open_log(const char *dir, const char *name) {
  char path[1024];
  snprintf(path, sizeof path, "%s/%s", dir, name);
  return open(path, O_WRONLY | O_CREAT | O_APPEND, 0600);
}

// Drop inherited SSH/session/secret variables; keep a minimal, explicit environment.
static int dropped(const char *entry) {
  static const char *prefixes[] = {"SSH_", "ANTHROPIC_", "CLAUDE_", "WORKLITE_", "PATH=", "NODE=", "XPC_", "__CF", "PWD=", "OLDPWD=", NULL};
  for (int i = 0; prefixes[i]; i++) if (strncmp(entry, prefixes[i], strlen(prefixes[i])) == 0) return 1;
  return 0;
}

static char **clean_environment(const char *home) {
  size_t count = 0;
  while (environ[count]) count++;
  char **env = calloc(count + 4, sizeof *env);
  size_t n = 0;
  for (size_t i = 0; i < count; i++) if (!dropped(environ[i])) env[n++] = environ[i];
  char *path = NULL;
  asprintf(&path, "PATH=%s/.local/bin:%s/bin:/usr/bin:/bin:/usr/sbin:/sbin", home, WORKLITE_NODE_DIR);
  env[n++] = path;
  char *node = NULL;
  asprintf(&node, "NODE=%s", WORKLITE_NODE);
  env[n++] = node;
  return env;
}

static void run_script(const char *action) {
  pid_t pid = fork();
  if (pid == 0) {
    char *argv[] = {"/bin/bash", WORKLITE_ROOT "/scripts/worklite-start.sh", (char *)action, NULL};
    execv(argv[0], argv);
    _exit(127);
  }
  if (pid > 0) { int status; waitpid(pid, &status, 0); }
}

int main(void) {
  const char *home = getenv("HOME");
  if (!home) return 1;
  char dir[512], logs[512], lockpath[600];
  snprintf(dir, sizeof dir, "%s/.worklite", home);
  snprintf(logs, sizeof logs, "%s/logs", dir);
  make_dir(dir); make_dir(logs);
  snprintf(lockpath, sizeof lockpath, "%s/launcher.lock", dir);
  int lock = open(lockpath, O_RDWR | O_CREAT, 0600);
  if (lock < 0 || flock(lock, LOCK_EX | LOCK_NB) != 0) return 0; // another instance is running

  struct sigaction action = {0};
  action.sa_handler = on_signal;
  sigaction(SIGTERM, &action, NULL);
  sigaction(SIGINT, &action, NULL);
  sigaction(SIGHUP, &action, NULL);

  char **env = clean_environment(home);
  int log = open_log(logs, "runtime.log");
  pid_t runner = fork();
  if (runner == 0) {
    close(lock);
    int null = open("/dev/null", O_RDONLY);
    dup2(null, 0); dup2(log, 1); dup2(log, 2);
    chdir(WORKLITE_ROOT);
    char *argv[] = {(char *)WORKLITE_NODE, "scripts/upgrade-runner.mjs", "start", NULL};
    execve(WORKLITE_NODE, argv, env);
    _exit(127);
  }
  int status = 0;
  while (runner > 0 && waitpid(runner, &status, 0) < 0 && errno == EINTR && !terminate) {}
  if (!terminate && WIFEXITED(status) && WEXITSTATUS(status) != 0) return WEXITSTATUS(status);

  // Services are up (or the runner was interrupted). Stay alive as the session owner.
  while (!terminate) pause();
  run_script("stop-services");
  return 0;
}
