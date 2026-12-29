"""Include the Python worker and FFmpeg in an offline K7 benchmark on Unix."""

import json
import resource
import subprocess
import sys
import time
from pathlib import Path

import psutil


def summary(values):
    ordered = sorted(values)
    if ordered:
        return [round(ordered[int((len(ordered) - 1) * q)], 2) for q in (0.5, 0.95, 1)]


def measure(scenarios):
    command = ["node", "--expose-gc", "test/bench.mjs", *scenarios]
    started = time.monotonic()
    totals, descriptors = [], []
    peaks = {}
    with subprocess.Popen(command, cwd=Path(__file__).resolve().parents[1]) as proc:
        root = psutil.Process(proc.pid)
        while proc.poll() is None:
            try:
                children = root.children(recursive=True)
            except psutil.NoSuchProcess:
                break
            memory, counts = 0, {}
            for child in [root, *children]:
                try:
                    with child.oneshot():
                        name = child.name().lower()
                        memory += child.memory_info().rss
                        counts[name] = counts.get(name, 0) + 1
                        if child is root:
                            descriptors.append(child.num_fds())
                except (psutil.NoSuchProcess, psutil.AccessDenied):
                    # A short-lived decoder may close between listing and sampling.
                    continue
            if memory:
                totals.append(memory / 2**20)
            for name, count in counts.items():
                peaks[name] = max(peaks.get(name, 0), count)
            try:
                proc.wait(timeout=0.1)
            except subprocess.TimeoutExpired:
                pass
        code = proc.wait()
    usage = resource.getrusage(resource.RUSAGE_CHILDREN)
    print(json.dumps({
        "name": "processes", "status": code, "elapsed": round(time.monotonic() - started, 2),
        "samples": len(totals), "distribution": "p50, p95, max",
        "totalMiB": summary(totals), "fds": summary(descriptors), "peaks": peaks,
        "cpuUser": round(usage.ru_utime, 3), "cpuSystem": round(usage.ru_stime, 3),
    }))
    return code


if __name__ == "__main__":
    sys.exit(measure(sys.argv[1:]))
