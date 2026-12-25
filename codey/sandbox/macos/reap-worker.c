/* Reap a single Seatbelt invocation, including children that left its group. */
#include <errno.h>
#include <libproc.h>
#include <limits.h>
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

int main(int argc, char **argv) {
	if (argc != 5) return 1;
	const char *marker = argv[1], *control = argv[2];
	pid_t keep = (pid_t)strtol(argv[3], NULL, 10);
	if (tagged(getpid(), marker, control)) return 1;
	if (argv[4][0] == 'v') return !tagged(keep, marker, control);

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
			if (pid <= 1 || pid == keep || !inspect(pid, &before) || !tagged(pid, marker, control) || !inspect(pid, &after) ||
				before.pbi_start_tvsec != after.pbi_start_tvsec || before.pbi_start_tvusec != after.pbi_start_tvusec) continue;
			if (kill(pid, SIGKILL) != 0 && errno != ESRCH) goto done;
			found = 1;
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
