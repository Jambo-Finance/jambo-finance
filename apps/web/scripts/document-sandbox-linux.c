#define _GNU_SOURCE
#include <elf.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/audit.h>
#include <linux/capability.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#include <poll.h>
#include <sched.h>
#include <signal.h>
#include <stdbool.h>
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
#include <sys/sysmacros.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <sys/xattr.h>
#include <unistd.h>

#if !defined(__linux__) || !defined(__x86_64__) || defined(__ILP32__)
#error The document sandbox is pinned to native x86-64 Linux.
#endif

/* ABI 6 appends network and IPC scope fields to the v1 UAPI header.
 * Use the stable three-field layout with Debian's older build headers. */
struct ruleset_abi6 {
    uint64_t handled_access_fs;
    uint64_t handled_access_net;
    uint64_t scoped;
};

enum {
    sandbox_failure = 125, maximum_read_paths = 192, maximum_tool_args = 128,
    execution_fd = 255, setup_socket_fd = 254, open_limit = 96,
};

static const char empty_exec_path[] = "";
static const uint64_t fs_read = LANDLOCK_ACCESS_FS_READ_FILE;
static const uint64_t fs_write_directory = LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR
    | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE
    | LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG | (1ULL << 13) | (1ULL << 14);

static _Noreturn void refuse(void)
{
    static const char message[] = "document-sandbox-linux unavailable\n";
    ssize_t written = write(STDERR_FILENO, message, sizeof(message) - 1);
    (void)written;
    _exit(sandbox_failure);
}

static bool is_standard_stream(int fd)
{
    struct stat state;
    if (fstat(fd, &state) != 0) return false;
    if (S_ISFIFO(state.st_mode) || (S_ISCHR(state.st_mode) && major(state.st_rdev) == 1 && minor(state.st_rdev) == 3)) return true;
    if (!S_ISSOCK(state.st_mode)) return false;
    /* libuv passes parent-created anonymous stream socketpairs for Node stdio. */
    struct sockaddr_un local, remote;
    socklen_t local_length = sizeof(local), remote_length = sizeof(remote);
    struct ucred peer;
    socklen_t peer_length = sizeof(peer);
    int kind;
    socklen_t kind_length = sizeof(kind);
    return getsockname(fd, (struct sockaddr *)&local, &local_length) == 0
        && getpeername(fd, (struct sockaddr *)&remote, &remote_length) == 0
        && local_length == offsetof(struct sockaddr_un, sun_path) && remote_length == offsetof(struct sockaddr_un, sun_path)
        && local.sun_family == AF_UNIX && remote.sun_family == AF_UNIX
        && getsockopt(fd, SOL_SOCKET, SO_TYPE, &kind, &kind_length) == 0
        && kind_length == sizeof(kind) && kind == SOCK_STREAM
        && getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &peer_length) == 0 && peer_length == sizeof(peer)
        && peer.pid == getppid() && peer.uid == geteuid();
}

static void require_unprivileged(void)
{
    struct __user_cap_header_struct header = { _LINUX_CAPABILITY_VERSION_3, 0 };
    struct __user_cap_data_struct caps[2] = {{0}};
    if (geteuid() == 0 || getuid() != geteuid() || getgid() != getegid()
        || syscall(SYS_capget, &header, caps) != 0 || caps[0].effective || caps[1].effective
        || caps[0].permitted || caps[1].permitted || caps[0].inheritable || caps[1].inheritable) refuse();
    for (int fd = 0; fd <= 2; ++fd) {
        if (!is_standard_stream(fd)) refuse();
    }
    if (syscall(SYS_close_range, 3U, UINT_MAX, 0) != 0) refuse();
}

static bool child_path(const char *parent, const char *child)
{
    size_t length = strlen(parent);
    return strncmp(parent, child, length) == 0 && (child[length] == '\0' || child[length] == '/');
}

static int open_policy_path(const char *path, struct stat *state, int access_mode)
{
    char canonical[PATH_MAX];
    if (path[0] != '/' || path[1] == '\0' || !realpath(path, canonical) || strcmp(canonical, path) != 0) refuse();
    int fd = open(path, access_mode | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0 || fstat(fd, state) != 0 || (state->st_uid != 0 && state->st_uid != geteuid())
        || (state->st_mode & 0022) != 0 || (!S_ISREG(state->st_mode) && !S_ISDIR(state->st_mode))) refuse();
    return fd;
}

static void require_elf_interpreter(int fd, off_t size, const char *expected)
{
    Elf64_Ehdr elf;
    if (pread(fd, &elf, sizeof(elf), 0) != sizeof(elf)
        || memcmp(elf.e_ident, ELFMAG, SELFMAG) || elf.e_ident[EI_CLASS] != ELFCLASS64
        || elf.e_ident[EI_DATA] != ELFDATA2LSB || elf.e_machine != EM_X86_64
        || (elf.e_type != ET_EXEC && elf.e_type != ET_DYN) || elf.e_phentsize != sizeof(Elf64_Phdr)
        || elf.e_phnum == 0 || elf.e_phnum > 256 || elf.e_phoff > (uint64_t)size
        || (uint64_t)size - elf.e_phoff < sizeof(Elf64_Phdr) * elf.e_phnum) refuse();
    bool found = false;
    for (size_t index = 0; index < elf.e_phnum; ++index) {
        Elf64_Phdr program;
        off_t header = (off_t)(elf.e_phoff + sizeof(program) * index);
        if (pread(fd, &program, sizeof(program), header) != sizeof(program)) refuse();
        if (program.p_type != PT_INTERP) continue;
        char interpreter[PATH_MAX], canonical[PATH_MAX];
        if (found || !expected || program.p_filesz < 2 || program.p_filesz > sizeof(interpreter)
            || program.p_offset > (uint64_t)size || (uint64_t)size - program.p_offset < program.p_filesz
            || pread(fd, interpreter, program.p_filesz, (off_t)program.p_offset) != (ssize_t)program.p_filesz
            || interpreter[0] != '/' || strnlen(interpreter, program.p_filesz) != program.p_filesz - 1
            || interpreter[program.p_filesz - 1] != '\0' || !realpath(interpreter, canonical)
            || strcmp(canonical, expected)) refuse();
        found = true;
    }
    if (found != (expected != NULL)) refuse();
}

static void require_executable(int descriptor, const struct stat *state)
{
    if (!S_ISREG(state->st_mode) || (state->st_mode & 0111) == 0
        || (state->st_mode & (S_ISUID | S_ISGID)) != 0 || state->st_size <= 0
        || fgetxattr(descriptor, "security.capability", NULL, 0) != -1
        || (errno != ENODATA && errno != ENOTSUP)) refuse();
}

static void add_path(int ruleset, int fd, uint64_t rights)
{
    struct landlock_path_beneath_attr rule = { .allowed_access = rights, .parent_fd = fd };
    if (syscall(SYS_landlock_add_rule, ruleset, LANDLOCK_RULE_PATH_BENEATH, &rule, 0) != 0) refuse();
}

static void restrict_files(const char *work, const char *executable, const char *loader, size_t count, char *const *read_paths)
{
    /* Deny all filesystem actions through ABI 6, plus nonlocal TCP,
     * abstract Unix sockets and signals to processes outside the domain. */
    const struct ruleset_abi6 attributes = {
        .handled_access_fs = (1ULL << 16) - 1,
        .handled_access_net = (1ULL << 0) | (1ULL << 1),
        .scoped = (1ULL << 0) | (1ULL << 1),
    };
    if (syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION) < 6
        || prctl(PR_SET_NO_NEW_PRIVS, 1L, 0L, 0L, 0L) != 0) refuse();
    int ruleset = (int)syscall(SYS_landlock_create_ruleset, &attributes, sizeof(attributes), 0);
    if (ruleset < 0 || child_path(work, executable)) refuse();

    struct stat state;
    int directory = open_policy_path(work, &state, O_PATH);
    if (!S_ISDIR(state.st_mode) || state.st_uid != geteuid() || (state.st_mode & 0077) != 0 || fchdir(directory) != 0) refuse();
    add_path(ruleset, directory, fs_write_directory);
    if (close(directory) != 0) refuse();

    int program = open_policy_path(executable, &state, O_RDONLY);
    require_executable(program, &state);
    require_elf_interpreter(program, state.st_size, loader);
    add_path(ruleset, program, fs_read | LANDLOCK_ACCESS_FS_EXECUTE);
    if (dup3(program, execution_fd, O_CLOEXEC) != execution_fd || close(program) != 0) refuse();
    if (loader) {
        if (child_path(work, loader) || !strcmp(loader, executable)) refuse();
        int interpreter = open_policy_path(loader, &state, O_RDONLY);
        require_executable(interpreter, &state);
        require_elf_interpreter(interpreter, state.st_size, NULL);
        add_path(ruleset, interpreter, fs_read | LANDLOCK_ACCESS_FS_EXECUTE);
        if (close(interpreter) != 0) refuse();
    }

    for (size_t index = 0; index < count; ++index) {
        if (child_path(work, read_paths[index])) refuse();
        int fd = open_policy_path(read_paths[index], &state, O_PATH);
        /* Directory rights let a tool enumerate names, not read file data. */
        add_path(ruleset, fd, S_ISDIR(state.st_mode) ? LANDLOCK_ACCESS_FS_READ_DIR : fs_read);
        if (close(fd) != 0) refuse();
    }
    if (syscall(SYS_landlock_restrict_self, ruleset, 0) != 0 || close(ruleset) != 0) refuse();
}

static void cap_limit(int resource, rlim_t maximum)
{
    struct rlimit current;
    if (getrlimit(resource, &current) != 0) refuse();
    if (current.rlim_max > maximum) current.rlim_max = maximum;
    if (current.rlim_cur > current.rlim_max) current.rlim_cur = current.rlim_max;
    if (setrlimit(resource, &current) != 0) refuse();
}

static void limit_job(void)
{
    cap_limit(RLIMIT_CORE, 0);
    cap_limit(RLIMIT_CPU, 120);
    cap_limit(RLIMIT_FSIZE, 32ULL * 1024 * 1024);
    cap_limit(RLIMIT_AS, 3ULL * 1024 * 1024 * 1024);
    /* The checked executable remains open at 255 only until exec succeeds.
     * No sandboxed process can reopen a descriptor numbered that high. */
    cap_limit(RLIMIT_NOFILE, open_limit);
}

#define ALLOW BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW)
#define DENY BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)
#define NO_SYSCALL BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOSYS)
#define APPROVE_EXEC BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_USER_NOTIF)
#define LOAD_ARG(n) BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[n]))
#define LOAD_ARG_HIGH(n) BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[n]) + 4)
#define EQ(value, yes, no) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (value), (yes), (no))
#define ALLOW_CALL(call) EQ(__NR_##call, 0, 1), ALLOW
#define THREAD_REQUIRED (CLONE_VM | CLONE_SIGHAND | CLONE_THREAD)
#define THREAD_FLAGS (THREAD_REQUIRED | CLONE_FS | CLONE_FILES | CLONE_SYSVSEM | CLONE_SETTLS \
    | CLONE_PARENT_SETTID | CLONE_CHILD_SETTID | CLONE_CHILD_CLEARTID)

static int restrict_syscalls(void)
{
    static struct sock_filter program[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
        EQ(AUDIT_ARCH_X86_64, 1, 0), BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),

        /* glibc falls back to clone when clone3 is unavailable. Only a
         * same-address-space thread in this process may be created. */
        EQ(__NR_clone3, 0, 1), NO_SYSCALL,
        EQ(__NR_clone, 0, 10), LOAD_ARG_HIGH(0), EQ(0, 1, 0), DENY,
        LOAD_ARG(0), BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, ~(uint32_t)THREAD_FLAGS, 0, 1), DENY,
        BPF_STMT(BPF_ALU | BPF_AND | BPF_K, THREAD_REQUIRED), EQ(THREAD_REQUIRED, 1, 0), DENY, ALLOW,

        /* The launcher parent approves one exec on the checked descriptor.
         * Without a listener, further attempts never reach the kernel exec. */
        EQ(__NR_execveat, 0, 7), LOAD_ARG(0), EQ(execution_fd, 1, 0), DENY,
        LOAD_ARG(4), EQ(AT_EMPTY_PATH, 1, 0), DENY, APPROVE_EXEC,

        /* This pre-exec socket is closed before untrusted code can run. */
        EQ(__NR_sendmsg, 0, 4), LOAD_ARG(0), EQ(setup_socket_fd, 1, 0), DENY, ALLOW,

        EQ(__NR_prlimit64, 0, 10), LOAD_ARG(0), EQ(0, 1, 0), DENY,
        LOAD_ARG(2), EQ(0, 1, 0), DENY, LOAD_ARG_HIGH(2), EQ(0, 1, 0), DENY, ALLOW,

        /* ClamAV reads a signed archive through a second handle to its open
         * file. Exclude standard streams and reserved launcher descriptors.
         * dup2 and dup3 (which can replace a chosen handle) stay denied. */
        EQ(__NR_dup, 0, 9), LOAD_ARG_HIGH(0), EQ(0, 1, 0), DENY,
        LOAD_ARG(0), BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 3, 1, 0), DENY,
        BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, open_limit, 1, 0), ALLOW, DENY,

        EQ(__NR_fcntl, 0, 10), LOAD_ARG(1),
        EQ(F_GETFD, 0, 1), ALLOW, EQ(F_SETFD, 0, 1), ALLOW,
        EQ(F_GETFL, 0, 1), ALLOW, EQ(F_DUPFD_CLOEXEC, 0, 1), ALLOW, DENY,

        EQ(__NR_prctl, 0, 8), LOAD_ARG(0), EQ(PR_SET_NAME, 0, 1), ALLOW,
        EQ(PR_GET_NAME, 0, 1), ALLOW, EQ(PR_GET_SECCOMP, 0, 1), ALLOW, DENY,

        ALLOW_CALL(read), ALLOW_CALL(write), ALLOW_CALL(readv), ALLOW_CALL(writev),
        ALLOW_CALL(pread64), ALLOW_CALL(pwrite64), ALLOW_CALL(open), ALLOW_CALL(openat), ALLOW_CALL(close),
        ALLOW_CALL(readlink), ALLOW_CALL(readlinkat), ALLOW_CALL(lseek), ALLOW_CALL(getdents64),
        ALLOW_CALL(stat), ALLOW_CALL(lstat), ALLOW_CALL(fstat), ALLOW_CALL(newfstatat), ALLOW_CALL(statx),
        ALLOW_CALL(access), ALLOW_CALL(faccessat), ALLOW_CALL(faccessat2), ALLOW_CALL(getcwd),
        ALLOW_CALL(ftruncate), ALLOW_CALL(truncate), ALLOW_CALL(fsync), ALLOW_CALL(fdatasync),
        ALLOW_CALL(mkdir), ALLOW_CALL(mkdirat), ALLOW_CALL(rmdir), ALLOW_CALL(unlink), ALLOW_CALL(unlinkat),
        ALLOW_CALL(rename), ALLOW_CALL(renameat), ALLOW_CALL(renameat2),
        ALLOW_CALL(brk), ALLOW_CALL(mmap), ALLOW_CALL(munmap), ALLOW_CALL(mprotect), ALLOW_CALL(mremap),
        ALLOW_CALL(madvise), ALLOW_CALL(msync), ALLOW_CALL(arch_prctl), ALLOW_CALL(set_tid_address),
        ALLOW_CALL(set_robust_list), ALLOW_CALL(rseq), ALLOW_CALL(futex), ALLOW_CALL(futex_waitv),
        ALLOW_CALL(rt_sigaction), ALLOW_CALL(rt_sigprocmask), ALLOW_CALL(rt_sigreturn), ALLOW_CALL(sigaltstack),
        ALLOW_CALL(getpid), ALLOW_CALL(getppid), ALLOW_CALL(gettid), ALLOW_CALL(getuid), ALLOW_CALL(geteuid),
        ALLOW_CALL(getgid), ALLOW_CALL(getegid), ALLOW_CALL(getrandom), ALLOW_CALL(uname),
        ALLOW_CALL(getrusage), ALLOW_CALL(getrlimit), ALLOW_CALL(sysinfo),
        ALLOW_CALL(clock_gettime), ALLOW_CALL(clock_getres), ALLOW_CALL(clock_nanosleep), ALLOW_CALL(nanosleep),
        ALLOW_CALL(gettimeofday), ALLOW_CALL(times), ALLOW_CALL(sched_yield), ALLOW_CALL(sched_getaffinity),
        ALLOW_CALL(exit), ALLOW_CALL(exit_group),
        DENY,
    };
    const struct sock_fprog filter = { .len = sizeof(program) / sizeof(program[0]), .filter = program };
    int listener = (int)syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_NEW_LISTENER, &filter);
    if (listener < 0) refuse();
    return listener;
}

static _Noreturn void execute_tool(const char *work, char *const *args)
{
    char temporary[PATH_MAX + 8], cache[PATH_MAX + 16], vips[PATH_MAX + 20];
    int temporary_length = snprintf(temporary, sizeof(temporary), "TMPDIR=%s", work);
    int cache_length = snprintf(cache, sizeof(cache), "XDG_CACHE_HOME=%s", work);
    int vips_length = snprintf(vips, sizeof(vips), "VIPSHOME=%s/vips-prefix", work);
    if (temporary_length < 0 || (size_t)temporary_length >= sizeof(temporary)
        || cache_length < 0 || (size_t)cache_length >= sizeof(cache)
        || vips_length < 0 || (size_t)vips_length >= sizeof(vips)) refuse();
    char *const environment[] = { "LANG=C", "LC_ALL=C", temporary, cache, "VIPS_CONCURRENCY=1", "VIPS_DISC_THRESHOLD=16m",
        "VIPS_BLOCK_UNTRUSTED=1", "VIPS_NOVECTOR=1", vips, NULL };
    syscall(SYS_execveat, execution_fd, empty_exec_path, args, environment, AT_EMPTY_PATH);
    refuse();
}

static bool denied_fd(int fd)
{
    if (fd < 0) return errno == EACCES || errno == EPERM || errno == ENOSYS;
    (void)close(fd);
    return false;
}

static void check_files(const char *input, const char *outside)
{
    char byte = 0;
    int allowed = open(input, O_RDONLY | O_NOFOLLOW);
    if (allowed < 3) refuse();
    int reader = dup(allowed);
    if (reader < 3 || reader >= open_limit || read(reader, &byte, 1) != 1 || byte != 'i'
        || close(reader) != 0 || close(allowed) != 0) refuse();
    if (dup(STDIN_FILENO) != -1 || errno != EPERM || dup(STDERR_FILENO) != -1 || errno != EPERM
        || dup(open_limit) != -1 || errno != EPERM || dup(execution_fd) != -1 || errno != EPERM
        || dup2(STDIN_FILENO, STDIN_FILENO) != -1 || errno != EPERM
        || dup3(STDIN_FILENO, open_limit - 1, O_CLOEXEC) != -1 || errno != EPERM) refuse();
    int output = open("result", O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
    if (output < 0 || write(output, "o", 1) != 1 || close(output) != 0) refuse();
    if (!denied_fd(open(input, O_WRONLY | O_TRUNC)) || !denied_fd(open(outside, O_RDONLY))
        || !denied_fd(open(outside, O_WRONLY | O_TRUNC))) refuse();
}

static void check_child(void)
{
    int pair[2];
    if (!denied_fd(socket(AF_INET, SOCK_STREAM, 0))
        || socketpair(AF_UNIX, SOCK_STREAM, 0, pair) != -1 || errno != EPERM
        || syscall(SYS_io_uring_setup, 1, NULL) != -1 || errno != EPERM
        || syscall(SYS_ptrace, 2, getppid(), 0, 0) != -1 || errno != EPERM
        || syscall(SYS_kill, getppid(), 0) != -1 || errno != EPERM
        || prctl(PR_GET_SECCOMP, 0L, 0L, 0L, 0L) != SECCOMP_MODE_FILTER) refuse();
    long spawned = syscall(SYS_clone, (unsigned long)CLONE_SIGHAND, 0, 0, 0, 0);
    if (spawned != -1 || errno != EPERM) refuse();
    if (fcntl(execution_fd, F_GETFD) != -1 || errno != EBADF) refuse();
    if (syscall(SYS_execveat, execution_fd, empty_exec_path, NULL, NULL, AT_EMPTY_PATH) != -1 || errno != ENOSYS) refuse();
}

union descriptor_message {
    struct cmsghdr alignment;
    unsigned char bytes[CMSG_SPACE(sizeof(int))];
};

static void send_listener(int descriptor)
{
    char ready = 's';
    struct iovec signal = { &ready, 1 };
    union descriptor_message control = {0};
    struct msghdr message = { .msg_iov = &signal, .msg_iovlen = 1,
        .msg_control = control.bytes, .msg_controllen = sizeof(control.bytes) };
    struct cmsghdr *header = CMSG_FIRSTHDR(&message);
    header->cmsg_level = SOL_SOCKET;
    header->cmsg_type = SCM_RIGHTS;
    header->cmsg_len = CMSG_LEN(sizeof(descriptor));
    memcpy(CMSG_DATA(header), &descriptor, sizeof(descriptor));
    if (sendmsg(setup_socket_fd, &message, MSG_NOSIGNAL) != 1
        || close(descriptor) != 0 || close(setup_socket_fd) != 0) refuse();
}

static int receive_listener(int channel)
{
    struct pollfd pending = { channel, POLLIN, 0 };
    if (poll(&pending, 1, 5000) != 1 || !(pending.revents & POLLIN)) return -1;
    char ready = '\0';
    struct iovec signal = { &ready, 1 };
    union descriptor_message control = {0};
    struct msghdr message = { .msg_iov = &signal, .msg_iovlen = 1,
        .msg_control = control.bytes, .msg_controllen = sizeof(control.bytes) };
    if (recvmsg(channel, &message, MSG_CMSG_CLOEXEC) != 1 || ready != 's'
        || (message.msg_flags & (MSG_TRUNC | MSG_CTRUNC))) return -1;
    struct cmsghdr *header = CMSG_FIRSTHDR(&message);
    if (!header || header->cmsg_level != SOL_SOCKET || header->cmsg_type != SCM_RIGHTS
        || header->cmsg_len != CMSG_LEN(sizeof(int)) || CMSG_NXTHDR(&message, header)) return -1;
    int descriptor;
    memcpy(&descriptor, CMSG_DATA(header), sizeof(descriptor));
    return descriptor;
}

static bool approve_initial_exec(int listener, pid_t child, char *const *args)
{
    struct pollfd pending = { listener, POLLIN, 0 };
    if (poll(&pending, 1, 5000) != 1 || !(pending.revents & POLLIN)) return false;
    struct seccomp_notif call = {0};
    if (ioctl(listener, SECCOMP_IOCTL_NOTIF_RECV, &call) != 0 || call.pid != (uint32_t)child || call.flags
        || call.data.arch != AUDIT_ARCH_X86_64 || call.data.nr != SYS_execveat || call.data.args[0] != execution_fd
        || call.data.args[1] != (uintptr_t)empty_exec_path || call.data.args[2] != (uintptr_t)args
        || call.data.args[4] != AT_EMPTY_PATH) return false;
    /* Only our single-threaded setup child can issue this notification.
     * The listener is closed before any later tool exec can be authorized. */
    struct seccomp_notif_resp answer = { .id = call.id, .flags = SECCOMP_USER_NOTIF_FLAG_CONTINUE };
    return ioctl(listener, SECCOMP_IOCTL_NOTIF_SEND, &answer) == 0;
}

static int run_isolated(const char *work, const char *tool, const char *loader, size_t count, char *const *read_paths,
    char *const *args, const char *check_input, const char *check_outside)
{
    int channels[2];
    if (socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0, channels) != 0) refuse();
    pid_t parent = getpid();
    pid_t child = fork();
    if (child < 0) refuse();
    if (child == 0) {
        /* The app can still cancel this supervised tool by killing the launcher. */
        if (prctl(PR_SET_PDEATHSIG, SIGKILL, 0L, 0L, 0L) != 0 || getppid() != parent
            || close(channels[0]) != 0 || dup3(channels[1], setup_socket_fd, O_CLOEXEC) != setup_socket_fd
            || close(channels[1]) != 0) refuse();
        restrict_files(work, tool, loader, count, read_paths);
        limit_job();
        int listener = restrict_syscalls();
        if (check_input) check_files(check_input, check_outside);
        send_listener(listener);
        execute_tool(work, args);
    }
    (void)close(channels[1]);
    int listener = receive_listener(channels[0]);
    (void)close(channels[0]);
    bool approved = listener >= 0 && approve_initial_exec(listener, child, args);
    if (listener >= 0) (void)close(listener);
    if (!approved) (void)kill(child, SIGKILL);
    pid_t waited;
    int status = 0;
    do { waited = waitpid(child, &status, 0); } while (waited < 0 && errno == EINTR);
    if (!approved || waited != child || !WIFEXITED(status)) return sandbox_failure;
    return WEXITSTATUS(status);
}

static bool test_file(const char *path, char byte)
{
    int fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0600);
    if (fd < 0) return false;
    ssize_t written = write(fd, &byte, 1);
    return close(fd) == 0 && written == 1;
}

static void append_check_path(char *path, const char *root, const char *suffix)
{
    int length = snprintf(path, PATH_MAX, "%s/%s", root, suffix);
    if (length < 0 || length >= PATH_MAX) refuse();
}

static void check_sandbox(void)
{
    char root[] = "/tmp/jambo-document-sandbox-XXXXXX";
    char tool[PATH_MAX], input[PATH_MAX], outside[PATH_MAX], work[PATH_MAX], result[PATH_MAX];
    ssize_t length = readlink("/proc/self/exe", tool, sizeof(tool) - 1);
    if (length < 1 || length == (ssize_t)sizeof(tool) - 1 || !mkdtemp(root)) refuse();
    tool[length] = '\0';
    append_check_path(input, root, "input");
    append_check_path(outside, root, "outside");
    append_check_path(work, root, "work");
    append_check_path(result, work, "result");
    bool ready = test_file(input, 'i') && test_file(outside, 'x') && mkdir(work, 0700) == 0;
    char *const paths[] = { input };
    char *const args[] = { tool, "--check-sandbox-child", NULL };
    int status = ready ? run_isolated(work, tool, NULL, 1, paths, args, input, outside) : sandbox_failure;
    (void)unlink(result);
    (void)unlink(outside);
    (void)unlink(input);
    (void)rmdir(work);
    if (rmdir(root) != 0 || status != 0) refuse();
    static const char ready_message[] = "document-sandbox-linux ready\n";
    if (write(STDOUT_FILENO, ready_message, sizeof(ready_message) - 1) != sizeof(ready_message) - 1) refuse();
}

int main(int argc, char **argv)
{
    if (argc == 2 && strcmp(argv[1], "--check-sandbox-child") == 0) {
        check_child();
        return 0;
    }
    require_unprivileged();
    (void)umask(0077);
    if (argc == 2 && strcmp(argv[1], "--check") == 0) {
        check_sandbox();
        return 0;
    }
    if (argc < 7 || strcmp(argv[1], "--run") != 0 || argv[5][0] < '0' || argv[5][0] > '9') refuse();
    char *end;
    errno = 0;
    unsigned long count = strtoul(argv[5], &end, 10);
    if (errno != 0 || *end != '\0' || count > maximum_read_paths || count + 6 >= (unsigned)argc) refuse();
    int separator = (int)count + 6;
    if (strcmp(argv[separator], "--") != 0 || argc - separator > maximum_tool_args) refuse();
    for (int index = 2; index < argc; ++index) {
        if (strlen(argv[index]) >= PATH_MAX) refuse();
    }
    argv[separator] = argv[3];
    const char *loader = !strcmp(argv[4], "-") ? NULL : argv[4];
    int status = run_isolated(argv[2], argv[3], loader, count, argv + 6, argv + separator, NULL, NULL);
    if (status == sandbox_failure) refuse();
    return status;
}
