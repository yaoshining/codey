/* Reap a single Seatbelt invocation, including children that left its group. */
#include <errno.h>
#include <libproc.h>
#include <limits.h>
#include <mach/mach.h>
#include <signal.h>
#include <stdlib.h>
#include <sys/proc.h>
#include <unistd.h>

/* Darwin's sandbox query SPI; verify the policy with a real worker at startup. */
extern int sandbox_check(pid_t, const char *, int, ...);
#define FILTER_PATH_NO_REPORT (1 | 0x40000000)

static int tagged(pid_t pid, const char *marker, const char *control) {
	return sandbox_check(pid, "file-read-data", FILTER_PATH_NO_REPORT, marker) == 0 &&
		sandbox_check(pid, "file-read-data", FILTER_PATH_NO_REPORT, control) == 1;
}

static int inspect(pid_t pid, struct proc_bsdinfo *info) {
	return proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, info, sizeof(*info)) == sizeof(*info) &&
		info->pbi_uid == getuid() && info->pbi_ruid == getuid() && info->pbi_status != SZOMB;
}

static int same_start(const struct proc_bsdinfo *before, const struct proc_bsdinfo *after) {
	return before->pbi_start_tvsec == after->pbi_start_tvsec && before->pbi_start_tvusec == after->pbi_start_tvusec;
}

static int audit_token(pid_t pid, audit_token_t *token) {
	mach_port_name_t task;
	if (task_name_for_pid(mach_task_self(), pid, &task) != KERN_SUCCESS) return 0;
	mach_msg_type_number_t count = TASK_AUDIT_TOKEN_COUNT;
	kern_return_t result = task_info(task, TASK_AUDIT_TOKEN, (task_info_t)token, &count);
	mach_port_deallocate(mach_task_self(), task);
	return result == KERN_SUCCESS;
}

static int stop_and_reap(pid_t pid, const struct proc_bsdinfo *before, audit_token_t *token,
	const char *marker, const char *control) {
	// SIGSTOP is asynchronous. Use generation-checked signals even after the stop:
	// another process can still send SIGCONT or SIGKILL while we inspect the PID.
	int result = proc_signal_with_audittoken(token, SIGSTOP);
	if (result != 0) return result == ESRCH;
	int reaped = 0;
	for (int wait = 0; wait < 20; ++wait) {
		struct proc_bsdinfo stopped, after;
		if (!inspect(pid, &stopped) || !same_start(before, &stopped)) break;
		if (stopped.pbi_status == SSTOP) {
			if (tagged(pid, marker, control) && inspect(pid, &after) && same_start(before, &after) && after.pbi_status == SSTOP) {
				result = proc_signal_with_audittoken(token, SIGKILL);
				if (result == 0 || result == ESRCH) return 1;
			}
			break;
		}
		usleep(1000);
	}
	if (before->pbi_status != SSTOP) {
		// A stale token cannot resume a replacement process either.
		reaped = proc_signal_with_audittoken(token, SIGCONT) == ESRCH;
	}
	return reaped;
}

int main(int argc, char **argv) {
	if (argc != 5) return 1;
	const char *marker = argv[1], *control = argv[2];
	pid_t keep = (pid_t)strtol(argv[3], NULL, 10);
	pid_t self = getpid(), parent = getppid();
	if (tagged(self, marker, control)) return 1;
	if (argv[4][0] == 'v') {
		audit_token_t token;
		return !tagged(keep, marker, control) || !audit_token(keep, &token);
	}

	pid_t *pids = NULL;
	int status = 1;
	for (int pass = 0, quiet = 0; pass < 64 && quiet < 3; ++pass) {
		int size = proc_listallpids(NULL, 0);
		if (size <= 0 || size > INT_MAX / (2 * (int)sizeof(*pids))) break;
		size *= 2;
		pid_t *list = realloc(pids, size * sizeof(*pids));
		if (!list) break;
		pids = list;
		int count = proc_listallpids(pids, size * sizeof(*pids));
		if (count <= 0 || count >= size) break;
		int found = 0;
		for (int i = 0; i < count; ++i) {
			pid_t pid = pids[i];
			struct proc_bsdinfo before, after;
			if (pid <= 1 || pid == keep || pid == self || pid == parent || !inspect(pid, &before) || !tagged(pid, marker, control)) continue;
			audit_token_t token;
			int has_token = audit_token(pid, &token);
			if (!inspect(pid, &after) || !same_start(&before, &after)) continue;
			found = 1;
			if (!has_token || !stop_and_reap(pid, &after, &token, marker, control)) goto done;
		}
		// A signaled process can still have forked between the snapshot and SIGKILL.
		quiet = found ? 0 : quiet + 1;
		if (quiet == 3) status = 0;
		else usleep(2000);
	}
done:
	free(pids);
	return status;
}
