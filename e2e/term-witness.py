# Notes who sends TERM to the run: blocks it, waits for it, writes the sender's pid, uid and command, and the last process tables.
import json, os, signal, subprocess, sys, threading, time
out, name = sys.argv[1], sys.argv[2]
sigs = {signal.SIGTERM, signal.SIGHUP, signal.SIGINT}
signal.pthread_sigmask(signal.SIG_BLOCK, sigs)
tables = []
def ps():
    return subprocess.run(['ps', '-eo', 'pid,ppid,pgid,sid,uid,lstart,args'], capture_output=True, text=True).stdout
def watch():
    while True:
        tables.append((time.time(), ps()))
        del tables[:-60]
        time.sleep(0.15)
threading.Thread(target=watch, daemon=True).start()
open(out + f'/witness-{name}.txt', 'a').write(f'up {os.getpid()} group {os.getpgrp()} uid {os.getuid()} {time.time()}\n')
for _ in range(6):
    i = signal.sigwaitinfo(sigs)
    now = time.time()
    line = next((l for t, tab in reversed(tables) for l in tab.splitlines() if l.split()[:1] == [str(i.si_pid)]), 'not in any table')
    with open(out + f'/witness-{name}.txt', 'a') as f:
        f.write(f'{now} signal {i.si_signo} code {i.si_code} from pid {i.si_pid} uid {i.si_uid}: {line[:900]}\n')
        f.flush(); os.fsync(f.fileno())
    with open(out + f'/witness-{name}-tables.txt', 'w') as f:
        for t, tab in tables[-40:]:
            f.write(f'=== {t}\n' + '\n'.join(l[:400] for l in tab.splitlines()) + '\n')
        f.flush(); os.fsync(f.fileno())
