// Linux x86-64 process supervisor. UMAMI_NATIVE_ONLY excludes the optional
// Landlock/seccomp backend entirely; it does not provide browser isolation.
// glibc's documented feature-test macro, not an application identifier.
// pi-lens-ignore: no-reserved-identifiers
#define _GNU_SOURCE 1
#ifndef LANDLOCK_CHROME_PATH
#define LANDLOCK_CHROME_PATH "browsers/unstaged/chrome-headless-shell"
#endif
#include <dirent.h>
#include <errno.h>
#include <limits.h>
#include <fcntl.h>
#include <linux/capability.h>
#include <linux/magic.h>
#ifndef UMAMI_NATIVE_ONLY
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#endif
#include <poll.h>
#include <sched.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/timerfd.h>
#include <sys/vfs.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

typedef char require_native_word_size[(sizeof(long) == 8) ? 1 : -1];

#ifndef UMAMI_NATIVE_ONLY
#define ARRAY(a) (sizeof(a) / sizeof((a)[0]))
#define ERRNO(e) (SECCOMP_RET_ERRNO | (e))
#define FIELD(x) offsetof(struct seccomp_data, x)
#define EQ(n, yes, no) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (n), (yes), (no))
#define LOAD(x) BPF_STMT(BPF_LD | BPF_W | BPF_ABS, FIELD(x))
#define RET(n) BPF_STMT(BPF_RET | BPF_K, (n))
#define ALLOW(n) EQ(SYS_##n, 0, 1), RET(SECCOMP_RET_ALLOW)

// Deliberately allowlist. In particular no socket/connect/bind,
// namespace changes, pidfd/ptrace/process_vm/kill, keyring, io_uring, file metadata mutations,
// SysV/POSIX IPC, mount APIs or input device access. AF_UNIX socketpair is unnamed and private.
static int seccomp_policy(int platform) {
    const unsigned ns = CLONE_NEWCGROUP | CLONE_NEWIPC | CLONE_NEWNET | CLONE_NEWNS |
                        CLONE_NEWPID | CLONE_NEWUSER | CLONE_NEWUTS | CLONE_PTRACE | CLONE_PARENT;
    struct sock_filter filter[] = {
        LOAD(arch), EQ(AUDIT_ARCH_X86_64, 1, 0), RET(SECCOMP_RET_KILL_PROCESS),
        LOAD(nr), BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, 0x40000000U, 0, 1), RET(ERRNO(ENOSYS)),
        EQ(SYS_clone3, 0, 1), RET(ERRNO(ENOSYS)), // glibc falls back to filtered clone
        EQ(SYS_clone, 0, 8), LOAD(args[0]),
        BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, ns, 0, platform ? 1 : 5), RET(ERRNO(EPERM)),
        // A clone exit signal targets its parent, even when kill()/tgkill() are denied.
        BPF_STMT(BPF_ALU | BPF_AND | BPF_K, 0xff), EQ(0, 2, 0), EQ(SIGCHLD, 1, 0),
        RET(ERRNO(EPERM)), RET(SECCOMP_RET_ALLOW),
        EQ(SYS_socketpair, 0, 4), LOAD(args[0]), EQ(AF_UNIX, 1, 0), RET(ERRNO(EPERM)), RET(SECCOMP_RET_ALLOW),
        // Self only. Hard limits cannot be raised under the zeroed capabilities.
        EQ(SYS_prlimit64, 0, 4), LOAD(args[0]), EQ(0, 1, 0), RET(ERRNO(EPERM)), RET(SECCOMP_RET_ALLOW),
        EQ(SYS_setpriority, 0, 7), LOAD(args[0]), EQ(PRIO_PROCESS, 1, 0), RET(ERRNO(EPERM)),
        LOAD(args[1]), EQ(0, 1, 0), RET(ERRNO(EPERM)), RET(SECCOMP_RET_ALLOW),
        EQ(SYS_prctl, 0, 10), LOAD(args[0]), EQ(PR_GET_NAME, 7, 0), EQ(PR_SET_NAME, 6, 0),
        EQ(PR_SET_VMA, 5, 0), EQ(PR_GET_NO_NEW_PRIVS, 4, 0), EQ(PR_SET_NO_NEW_PRIVS, 3, 0),
        EQ(PR_CAPBSET_READ, 2, 0), EQ(PR_GET_DUMPABLE, 1, 0), RET(ERRNO(EPERM)), RET(SECCOMP_RET_ALLOW),
        // Chromium uses sendto with a NULL destination on connected private socketpairs.
        EQ(SYS_sendto, 0, 7), LOAD(args[4]), EQ(0, 1, 0), RET(ERRNO(EPERM)),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, FIELD(args[4]) + 4),
        EQ(0, 1, 0), RET(ERRNO(EPERM)), RET(SECCOMP_RET_ALLOW),
        ALLOW(capget), ALLOW(capset),
        // No async-I/O owner/signal setters: those can target other same-UID processes.
        EQ(SYS_fcntl, 0, 10), LOAD(args[1]), EQ(F_DUPFD, 7, 0), EQ(F_DUPFD_CLOEXEC, 6, 0),
        EQ(F_GETFD, 5, 0), EQ(F_SETFD, 4, 0), EQ(F_GETFL, 3, 0), EQ(F_SETFL, 2, 0),
        EQ(F_ADD_SEALS, 1, 0), RET(ERRNO(EPERM)), RET(SECCOMP_RET_ALLOW),
        EQ(SYS_ioctl, 0, 8), LOAD(args[1]), EQ(FIONREAD, 5, 0), EQ(FIONBIO, 4, 0),
        EQ(TIOCGWINSZ, 3, 0), EQ(TCGETS, 2, 0), EQ(FIOCLEX, 1, 0),
        RET(ERRNO(EPERM)), RET(SECCOMP_RET_ALLOW),
        ALLOW(read), ALLOW(write), ALLOW(readv), ALLOW(writev), ALLOW(pread64), ALLOW(pwrite64),
        ALLOW(preadv), ALLOW(pwritev), ALLOW(preadv2), ALLOW(pwritev2), ALLOW(lseek), ALLOW(close),
        ALLOW(close_range), ALLOW(open), ALLOW(openat), ALLOW(openat2), ALLOW(creat), ALLOW(fstat),
        ALLOW(stat), ALLOW(lstat), ALLOW(newfstatat), ALLOW(statx), ALLOW(access), ALLOW(faccessat),
        ALLOW(faccessat2), ALLOW(readlink), ALLOW(readlinkat), ALLOW(getdents), ALLOW(getdents64),
        ALLOW(getcwd), ALLOW(chdir), ALLOW(fchdir), ALLOW(statfs), ALLOW(fstatfs),
        ALLOW(unlink), ALLOW(unlinkat), ALLOW(rmdir), ALLOW(mkdir), ALLOW(mkdirat), ALLOW(rename),
        ALLOW(renameat), ALLOW(renameat2), ALLOW(link), ALLOW(linkat), ALLOW(ftruncate), ALLOW(truncate),
        ALLOW(fallocate), ALLOW(fsync), ALLOW(fdatasync), ALLOW(umask), ALLOW(flock),
        ALLOW(mmap), ALLOW(mprotect), ALLOW(munmap), ALLOW(mremap), ALLOW(madvise), ALLOW(brk),
        ALLOW(msync), ALLOW(mincore), ALLOW(memfd_create),
        ALLOW(pipe), ALLOW(pipe2), ALLOW(dup), ALLOW(dup2), ALLOW(dup3),
        ALLOW(epoll_create), ALLOW(epoll_create1), ALLOW(epoll_ctl), ALLOW(epoll_wait), ALLOW(epoll_pwait),
        ALLOW(epoll_pwait2), ALLOW(poll), ALLOW(ppoll), ALLOW(pselect6), ALLOW(select),
        ALLOW(eventfd), ALLOW(eventfd2), ALLOW(timerfd_create), ALLOW(timerfd_settime), ALLOW(timerfd_gettime),
        ALLOW(shutdown), ALLOW(getsockopt), ALLOW(setsockopt), ALLOW(getsockname), ALLOW(getpeername),
        ALLOW(sendmsg), ALLOW(recvmsg), ALLOW(recvfrom), ALLOW(recvmmsg), ALLOW(sendmmsg),
        ALLOW(fork), ALLOW(vfork), ALLOW(execve), ALLOW(execveat), ALLOW(wait4), ALLOW(waitid),
        ALLOW(exit), ALLOW(exit_group), ALLOW(setsid), ALLOW(getsid), ALLOW(getpgid), ALLOW(getpgrp),
        ALLOW(getpid), ALLOW(gettid), ALLOW(getppid), ALLOW(getuid), ALLOW(getgid), ALLOW(geteuid),
        ALLOW(getegid), ALLOW(getgroups), ALLOW(getresuid), ALLOW(getresgid), ALLOW(getrlimit), ALLOW(getrusage),
        ALLOW(rt_sigaction), ALLOW(rt_sigprocmask), ALLOW(rt_sigreturn), ALLOW(rt_sigsuspend),
        ALLOW(rt_sigtimedwait), ALLOW(rt_sigpending), ALLOW(sigaltstack), ALLOW(signalfd4),
        ALLOW(sched_yield), ALLOW(sched_getparam), ALLOW(sched_getscheduler),
        ALLOW(sched_get_priority_min), ALLOW(sched_get_priority_max), ALLOW(sched_getaffinity),
        ALLOW(getpriority), ALLOW(getcpu), ALLOW(futex), ALLOW(futex_waitv), ALLOW(set_robust_list),
        ALLOW(set_tid_address), ALLOW(rseq), ALLOW(membarrier), ALLOW(arch_prctl),
        ALLOW(gettimeofday), ALLOW(clock_gettime), ALLOW(clock_getres), ALLOW(clock_nanosleep),
        ALLOW(nanosleep), ALLOW(time), ALLOW(times), ALLOW(getitimer), ALLOW(setitimer),
        ALLOW(uname), ALLOW(sysinfo), ALLOW(getrandom), ALLOW(restart_syscall),
        RET(ERRNO(EPERM)),
    };
    struct sock_fprog prog = { .len = ARRAY(filter), .filter = filter };
    return syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 0, &prog);
}

static int abi(void) {
    return syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
}

static int rule(int rules, const char *path, uint64_t access, int optional) {
    int fd = open(path, O_PATH | O_CLOEXEC);
    if (fd == -1) return optional && errno == ENOENT ? 0 : -1;
    struct landlock_path_beneath_attr attr = { .allowed_access = access, .parent_fd = fd };
    int result = syscall(SYS_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &attr, 0);
    close(fd);
    return result;
}

#define FILE_READ LANDLOCK_ACCESS_FS_READ_FILE
#define DIR_READ LANDLOCK_ACCESS_FS_READ_DIR
#define EXEC LANDLOCK_ACCESS_FS_EXECUTE
#define FILE_WRITE LANDLOCK_ACCESS_FS_WRITE_FILE
#define TEMP_ACCESS (FILE_READ | DIR_READ | FILE_WRITE | LANDLOCK_ACCESS_FS_TRUNCATE | \
    LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_MAKE_DIR | \
    LANDLOCK_ACCESS_FS_MAKE_REG | LANDLOCK_ACCESS_FS_REFER)

static int filesystem(const char *stage, const char *scratch, const char *node, const char *browser) {
    // ABI 4 recognizes the first 15 FS and both TCP rights. TCP has no permitted ports.
    const struct { uint64_t fs, net; } rights = { (1ULL << 15) - 1, 3 };
    int rules = syscall(SYS_landlock_create_ruleset, &rights, sizeof(rights), 0);
    if (rules == -1) return -1;
    const char *loader = "/lib64/ld-linux-x86-64.so.2";
    const char *info[] = { "/proc/cpuinfo", "/proc/meminfo", "/proc/stat", "/proc/uptime",
        "/proc/sys/kernel/random/uuid", "/sys/devices/system/cpu/online",
        "/sys/devices/system/cpu/possible", "/sys/devices/system/cpu/present" };
    int ok = rule(rules, stage, FILE_READ | DIR_READ, 0) == 0 &&
        rule(rules, scratch, TEMP_ACCESS, 0) == 0 &&
        rule(rules, node, FILE_READ | EXEC, 0) == 0 &&
        rule(rules, browser, FILE_READ | EXEC, 0) == 0 &&
        rule(rules, loader, FILE_READ | EXEC, 0) == 0 &&
        rule(rules, "/proc", DIR_READ, 0) == 0 &&
        rule(rules, "/dev/null", FILE_READ | FILE_WRITE, 0) == 0 &&
        rule(rules, "/dev/urandom", FILE_READ, 0) == 0;
    for (size_t i = 0; ok && i < ARRAY(info); ++i) ok = rule(rules, info[i], FILE_READ, 1) == 0;
    int result = ok ? syscall(SYS_landlock_restrict_self, rules, 0) : -1;
    close(rules);
    return result;
}

#endif

static int limit(int which, rlim_t value) {
    const struct rlimit lim = { value, value };
    return setrlimit(which, &lim);
}

static int write_control(int fd, const char *value) {
    size_t len = strlen(value);
    ssize_t result;
    do result = write(fd, value, len); while (result < 0 && errno == EINTR);
    return result == (ssize_t)len ? 0 : -1;
}

static int cleanup_group(int killfd, int life) {
    int killed = write_control(killfd, "1");
    // A pidfd prevents signalling an unrelated process if the numeric PID was recycled.
    if (life >= 0) syscall(SYS_pidfd_send_signal, life, SIGKILL, NULL, 0);
    // The parent is a subreaper. The independent JS side checks cgroup.events too.
    const struct timespec pause = { .tv_nsec = 20000000 };
    for (int i = 0; i < 80; ++i) {
        while (waitpid(-1, NULL, WNOHANG) > 0) {}
        if (errno == ECHILD) return killed;
        nanosleep(&pause, NULL);
    }
    return -1;
}

// The guard is single-threaded, so this is its entire direct-child set, including
// adopted orphans. A listed child cannot have its PID recycled until we reap it.
static int owned_children(void) {
    char path[96];
    snprintf(path, sizeof(path), "/proc/self/task/%ld/children", (long)getpid());
    return open(path, O_RDONLY | O_CLOEXEC);
}

#define WAIT_ALL_CHILDREN 0x40000000

static int child_is_waitable(pid_t pid) {
    siginfo_t info = {0};
    return waitid(P_PID, (id_t)pid, &info, WEXITED | WNOHANG | WNOWAIT | WAIT_ALL_CHILDREN) == 0;
}

static void kill_owned_children(int plain) {
    int fd = owned_children();
    if (fd < 0) return;
    char list[8192];
    ssize_t len = read(fd, list, sizeof(list) - 1);
    close(fd);
    if (len <= 0) return;
    list[len] = 0;
    // The tail may be truncated. Never signal a partially read PID.
    for (char *p = list, *end; *p; p = end + 1) {
        long pid = strtol(p, &end, 10);
        if (pid <= 1 || *end != ' ') break;
        if (pid > INT_MAX) break;
        if (plain) {
            // Only this single-threaded guard reaps its children. With SIGCHLD
            // defaulted, a child confirmed by waitid cannot exit and recycle its PID here.
            if (child_is_waitable((pid_t)pid)) kill((pid_t)pid, SIGKILL);
            continue;
        }
        int life = syscall(SYS_pidfd_open, pid, 0);
        if (life >= 0) {
            syscall(SYS_pidfd_send_signal, life, SIGKILL, NULL, 0);
            close(life);
        }
    }
}

static int arm(int seconds);

static int cleanup_platform(int life, int plain) {
    if (life >= 0) syscall(SYS_pidfd_send_signal, life, SIGKILL, NULL, 0);
    int budget = arm(2);
    if (budget < 0) return -1;
    struct pollfd timer = { .fd = budget, .events = POLLIN };
    int clean = 0;
    do {
        pid_t reaped;
        // Bound work per pass so continuous creation cannot postpone the deadline check.
        for (int i = 0; i < 256; ++i) {
            reaped = waitpid(-1, NULL, WNOHANG | WAIT_ALL_CHILDREN);
            if (reaped < 0 && errno == ECHILD) { clean = 1; break; }
            if (reaped <= 0) break;
        }
        if (clean) break;
        // Exits during enumeration can make the proc snapshot incomplete. Repeat; only
        // waitpid(ECHILD), not an empty proc read, proves the owned tree is gone.
        kill_owned_children(plain);
    } while (poll(&timer, 1, 20) == 0);
    close(budget);
    return clean ? 0 : -1;
}

static int arm(int seconds) {
    int fd = timerfd_create(CLOCK_BOOTTIME, TFD_CLOEXEC);
    struct itimerspec expiry = { .it_value = { .tv_sec = seconds } };
    if (fd < 0 || timerfd_settime(fd, 0, &expiry, NULL)) return -1;
    return fd;
}

static volatile sig_atomic_t stopping;
static void stop(int unused) { (void)unused; stopping = 1; }

static int drop_caps(void) {
    const uint32_t capability_abi_v3 = 0x20080522; // Linux UAPI capability.h
    struct __user_cap_header_struct header = { .version = capability_abi_v3 };
    struct __user_cap_data_struct data[2] = {{0}, {0}};
    return prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0) ||
           syscall(SYS_capset, &header, &data);
}

static int close_extra_fds(int plain) {
    if (!syscall(SYS_close_range, 3U, ~0U, 0)) return 0;
    if (!plain || (errno != ENOSYS && errno != EINVAL)) return -1;
    DIR *dir = opendir("/proc/self/fd");
    if (!dir) return -1;
    int own = dirfd(dir), error = 0;
    for (;;) {
        errno = 0;
        struct dirent *entry = readdir(dir);
        if (!entry) { error = errno; break; }
        char *end;
        long fd = strtol(entry->d_name, &end, 10);
        if (*end || fd < 3 || fd > INT_MAX || fd == own) continue;
        if (close((int)fd) && errno != EINTR) { error = errno; break; }
    }
    if (closedir(dir) && !error) return -1;
    if (error) { errno = error; return -1; }
    return 0;
}

static int worker(int parent, const char *stage, const char *scratch, int platform, char **argv) {
    char node[4096], browser[4096], libs[4096], fonts[4096], conf[4096], browsers[4096];
    // The stager creates a fixed canonical browser entry with no symlinks.
    if (strlen(stage) >= 3500) return -1;
    snprintf(node, sizeof(node), "%s/bin/node", stage);
    snprintf(browser, sizeof(browser), "%s/%s", stage, LANDLOCK_CHROME_PATH);
    snprintf(libs, sizeof(libs), "%s/lib", stage);
    snprintf(fonts, sizeof(fonts), "%s/etc/fonts/landlock.conf", stage);
    snprintf(conf, sizeof(conf), "%s/etc/empty", stage);
    snprintf(browsers, sizeof(browsers), "%s/browsers", stage);
    int plain = platform == 2;
    if (prctl(PR_SET_PDEATHSIG, SIGKILL) || getppid() != parent ||
        close_extra_fds(plain) || chdir(stage) || clearenv() ||
        setenv("HOME", scratch, 1) || setenv("TMPDIR", scratch, 1) ||
        setenv("XDG_CACHE_HOME", scratch, 1) || setenv("XDG_CONFIG_HOME", scratch, 1) ||
        setenv("FONTCONFIG_FILE", fonts, 1) || setenv("FONTCONFIG_PATH", scratch, 1) ||
        setenv("OPENSSL_CONF", conf, 1) || setenv("LD_LIBRARY_PATH", libs, 1) ||
        setenv("PLAYWRIGHT_BROWSERS_PATH", browsers, 1) ||
        setenv("PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS", "1", 1) || setenv("LANG", "C.UTF-8", 1) ||
        limit(RLIMIT_CORE, 0) || limit(RLIMIT_FSIZE, 64 * 1024 * 1024) || limit(RLIMIT_NOFILE, 1024) ||
        prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) || drop_caps()) return -1;
#ifndef UMAMI_NATIVE_ONLY
    if (!plain && (filesystem(stage, scratch, node, browser) || seccomp_policy(platform))) return -1;
#endif
    argv[0] = node; // caller passes a writable argv vector with one reserved element
    execv(node, argv);
    return -1;
}

static int preflight_error(const char *operation, int code) {
    // Fixed labels and numeric errno only; no stage path, command, arguments, or environment.
    fprintf(stderr, "Landlock preflight: %s (errno=%d)\n", operation, code);
    return 125;
}

static int preflight_failed(const char *operation) {
    return preflight_error(operation, errno);
}

int main(int argc, char **argv) {
    int plain = argc == 2 ? !strcmp(argv[1], "--preflight-native") :
        argc >= 7 && !strcmp(argv[2], "--native-managed");
    int preflight = argc == 2 && (plain || !strcmp(argv[1], "--preflight") || !strcmp(argv[1], "--preflight-platform"));
    if (getuid() == 0 || getuid() != geteuid() || getgid() != getegid()) {
        return preflight ? preflight_error("unprivileged uid/gid required", EPERM) : 125;
    }
    // Exited children must remain waitable until this guard explicitly reaps them.
    struct sigaction child_action = { .sa_handler = SIG_DFL };
    sigemptyset(&child_action.sa_mask);
    if (plain && sigaction(SIGCHLD, &child_action, NULL))
        return preflight ? preflight_failed("SIGCHLD") : 125;
#ifdef UMAMI_NATIVE_ONLY
    if (!plain) return 125;
#else
    if (!plain && abi() < 4) return preflight ? preflight_failed("Landlock ABI >= 4 required") : 125;
#endif
    if (preflight) {
        int platform = plain || !strcmp(argv[1], "--preflight-platform");
        struct sigaction action = { .sa_handler = stop };
        sigemptyset(&action.sa_mask);
        if (sigaction(SIGTERM, &action, NULL) || sigaction(SIGINT, &action, NULL))
            return preflight_failed("sigaction");
        if (!plain && prctl(PR_SET_DUMPABLE, 0)) return preflight_failed("PR_SET_DUMPABLE");
        if (prctl(PR_SET_CHILD_SUBREAPER, 1)) return preflight_failed("PR_SET_CHILD_SUBREAPER");
        if (prctl(PR_SET_PDEATHSIG, SIGTERM)) return preflight_failed("PR_SET_PDEATHSIG");
        if (setsid() == -1) return preflight_failed("setsid");
        if (close_extra_fds(plain)) return preflight_failed("close extra fds");
        int timer = arm(2), ready[2];
        if (timer < 0 || pipe2(ready, O_CLOEXEC)) return preflight_failed("timer/pipe");
        close(timer);
        close(ready[0]);
        close(ready[1]);
        pid_t child = fork();
        if (child < 0) return preflight_failed("fork");
        if (child == 0) _exit(0);
        int life_probe = plain ? -1 : syscall(SYS_pidfd_open, child, 0);
        int identity_ok = plain ? child_is_waitable(child) :
            life_probe >= 0 && syscall(SYS_pidfd_send_signal, life_probe, 0, NULL, 0) == 0;
        int saved_errno = errno;
        if (life_probe >= 0) close(life_probe);
        if (waitpid(child, NULL, 0) != child) return preflight_failed("waitpid");
        if (!identity_ok) return preflight_error(plain ? "waitid" : "pidfd", saved_errno);
        if (limit(RLIMIT_CORE, 0) || limit(RLIMIT_FSIZE, 64 * 1024 * 1024) || limit(RLIMIT_NOFILE, 1024))
            return preflight_failed("rlimit");
        if (drop_caps()) return preflight_failed("clear capabilities");
        if (platform) {
            int children = owned_children();
            int life = plain ? -1 : syscall(SYS_pidfd_open, getpid(), 0);
            if (children < 0 || (!plain && (life < 0 || syscall(SYS_pidfd_send_signal, life, 0, NULL, 0))))
                return preflight_failed("proc children or self pidfd");
            close(children);
            if (life >= 0) close(life);
        }
        if (plain) return stopping ? preflight_error("interrupted", EINTR) : 0;
#ifndef UMAMI_NATIVE_ONLY
        const struct { uint64_t fs, net; } rights = { (1ULL << 15) - 1, 3 };
        int rules = syscall(SYS_landlock_create_ruleset, &rights, sizeof(rights), 0);
        if (rules < 0 || prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) ||
            syscall(SYS_landlock_restrict_self, rules, 0) || close(rules) || seccomp_policy(platform))
            return preflight_failed("Landlock/seccomp install");
        if (socket(AF_INET, SOCK_STREAM, 0) != -1 || errno != EPERM)
            return preflight_failed("socket denial");
        if (kill(getpid(), 0) != -1 || errno != EPERM) return preflight_failed("signal denial");
        if (open("/proc/self/status", O_RDONLY) != -1 || errno != EACCES)
            return preflight_failed("filesystem denial");
        return stopping ? preflight_error("interrupted", EINTR) : 0;
#else
        return 125;
#endif
    }
    if (argc < 7) return 125;
    int app = atoi(argv[1]), seconds = atoi(argv[5]);
    char *group = argv[2], *scratch = argv[3], *stage = argv[4];
    int platform = plain ? 2 : !strcmp(group, "--platform-managed");
    struct statfs cg, tmp;
    struct sigaction action = { .sa_handler = stop };
    sigemptyset(&action.sa_mask);
    if (app <= 1 || seconds < 1 || seconds > 45 || getppid() != app ||
        sigaction(SIGTERM, &action, NULL) || sigaction(SIGINT, &action, NULL) ||
        prctl(PR_SET_PDEATHSIG, SIGTERM) || getppid() != app || prctl(PR_SET_CHILD_SUBREAPER, 1) ||
        setsid() == -1 || (!platform && (statfs(group, &cg) || cg.f_type != CGROUP2_SUPER_MAGIC)) ||
        statfs(scratch, &tmp) || tmp.f_type != TMPFS_MAGIC) return 125;
    // In confined modes, protect the guard's control fds from the same-UID child.
    // Native-managed is for trusted workloads and does not provide that boundary.
    if ((!plain && prctl(PR_SET_DUMPABLE, 0)) || close_extra_fds(plain)) return 125;
    int move = -1, killfd = -1;
    if (platform) {
        int children = owned_children();
        if (children < 0) return 125;
        close(children);
    } else {
        int dir = open(group, O_PATH | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
        if (dir < 0) return 125;
        move = openat(dir, "cgroup.procs", O_WRONLY | O_CLOEXEC);
        killfd = openat(dir, "cgroup.kill", O_WRONLY | O_CLOEXEC);
        close(dir);
        if (move < 0 || killfd < 0) return 125;
    }
    int deadline_fd = arm(seconds), ready[2];
    if (deadline_fd < 0 || pipe2(ready, O_CLOEXEC) || stopping) return 125;
    pid_t parent = getpid(), child = fork();
    if (child == 0) {
        close(ready[1]);
        char go;
        if (read(ready[0], &go, 1) == 1 && go == 'y') worker(parent, stage, scratch, platform, &argv[5]);
        _exit(125);
    }
    close(ready[0]);
    char pid[32];
    snprintf(pid, sizeof(pid), "%d", child);
    // Require a stable child identity before release; strict mode also charges it first.
    int life = !plain && child > 0 ? syscall(SYS_pidfd_open, child, 0) : -1;
    if (child <= 0 || (plain ? !child_is_waitable(child) : life < 0) || (!platform && write_control(move, pid)) || stopping || write_control(ready[1], "y")) {
        close(ready[1]); // a child not yet admitted sees EOF and cannot execute
        if (platform && cleanup_platform(life, plain)) return 126;
        if (!platform) cleanup_group(killfd, life);
        return 125;
    }
    close(ready[1]);
    if (move >= 0) close(move);
    int status = 0, done = 0;
    struct pollfd timer = { .fd = deadline_fd, .events = POLLIN };
    while (!stopping) {
        pid_t waited = waitpid(child, &status, WNOHANG);
        if (waited == child) { done = 1; break; }
        if (waited < 0 && errno != EINTR) break;
        if (poll(&timer, 1, 30) > 0) break;
    }
    if (platform) {
        // Only this trusted process assigns 126 (unconfirmed cleanup). The worker's
        // raw status must never masquerade as the guard's cleanup verdict.
        if (cleanup_platform(life, plain)) return 126;
        if (!done) return 124;
        return WIFEXITED(status) && WEXITSTATUS(status) == 0 ? 0 : 125;
    }
    if (cleanup_group(killfd, life)) return 125;
    return done && WIFEXITED(status) ? WEXITSTATUS(status) : 124;
}
