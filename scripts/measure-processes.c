// Read just the two measured process trees. A system-wide ps sample blocked
// for minutes on a busy host and left the interval without memory samples.
#include <errno.h>
#include <libproc.h>
#include <mach/mach_time.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/proc_info.h>
#include <sys/resource.h>

static double seconds;
static void tree(int pid, bool root) {
    struct rusage_info_v6 r;
    if (proc_pid_rusage(pid, RUSAGE_INFO_V6, (rusage_info_t *)&r) < 0) {
        if (!root && errno == ESRCH) return;
        perror("Process resource counters");
        exit(1);
    }
    int children[1024];
    int bytes = proc_listpids(PROC_PPID_ONLY, pid, children, sizeof(children));
    if (bytes < 0 || bytes >= sizeof(children) || bytes % sizeof(int)) {
        fprintf(stderr, "Cannot enumerate children of %d (%d bytes)\n", pid, bytes);
        exit(1);
    }
    if (!root) putchar(',');
    printf("{\"pid\":%d,\"start\":%llu,\"cpu\":%.9f,\"rss\":%.4f,\"footprint\":%.4f,\"energyNJ\":%llu}",
           pid, r.ri_proc_start_abstime, (r.ri_user_time + r.ri_system_time) * seconds,
           r.ri_resident_size / 1048576., r.ri_phys_footprint / 1048576., r.ri_energy_nj);
    for (int i = 0; i < bytes / sizeof(int); i++) if (children[i] > 0) tree(children[i], false);
}

int main(int argc, char **argv) {
    mach_timebase_info_data_t tb;
    if (argc != 3 || mach_timebase_info(&tb) != KERN_SUCCESS) return 1;
    seconds = tb.numer / (tb.denom * 1e9);
    for (int i = 1; i < argc; i++) {
        char *end;
        long pid = strtol(argv[i], &end, 10);
        if (*end || pid < 1 || pid > INT_MAX) return 1;
        fputs(i == 1 ? "{\"server\":[" : ",\"browser\":[", stdout);
        tree((int)pid, true);
        putchar(']');
    }
    puts("}");
    return 0;
}
