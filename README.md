# Background jobs

Long-running commands for the agents of a Pi. An agent starts a command in the background, carries on or ends its
turn, and is woken with the result when the command exits. No call waits, so nothing is capped by a tool's time limit.

## Tools

- `job_start({ command, name?, cwd?, notify? })`: runs the command detached and answers at once with an id (`job-1`).
  With `notify`, a pattern, the agent is also woken once when a line of the output first matches it, while the job
  keeps running.
- `job_output({ id, offset?, bytes?, filter? })`: reads the job's output, the newest bytes or from an offset.
- `job_wait({ ids, mode?, timeout? })`: waits inside one call, for up to an hour, when the result is needed in the turn.
- `job_stop({ id })`: stops the running job's process group (POSIX) or owned process tree (Windows).
- `job_list()`: the conversation's jobs with their state.

## How it behaves

- A job runs on the machine the conversation works on when it starts: this Pi's own machine, an SSH host or a Radius
  machine. It is watched and stopped there even if the conversation moves to another machine later.
- A job is not tied to the session's worker or the Pi's server: it keeps running through a restart of either, and its
  watcher picks it up again.
- When a job exits, the agent gets a message with the exit code, how long it ran and the end of its output. A job the
  agent stopped sends none.
- While a job's machine cannot be reached, its watcher keeps trying, once a minute after the first few tries.
- Each job has a folder on its machine, under `~/.local/state/pi-roam-jobs/` (or `$XDG_STATE_HOME`), holding its
  output and exit code. The folders of the oldest finished jobs are removed once a conversation has more than 30.

## In the coding rail

![A session's jobs under its row in the rail: one running, one done, two failed](docs/rail.png)

A session's jobs are listed under its row in the left rail: a running job with its time so far, an ended one with how
long it took or its exit code. A finished job leaves the list after two minutes, a failed one after three, a stopped one
after one. Only the Pi's owners see the list, and only for sessions whose row the rail shows.

## Requirements

- **POSIX:** a POSIX shell on the job's machine. Commands run with `bash` where it is installed, else `sh`.
  Stop sends SIGTERM, then SIGKILL after two seconds.
- **Windows:** Pi Roam's Git Bash shell, Windows PowerShell with `Add-Type` allowed, and support for nested
  Windows Job Objects. Commands use Bash syntax. Use a native absolute `cwd`, for example `C:\Build Area\app`.
  If the supervisor cannot own the process tree, startup fails rather than falling back to killing by PID.

The target machine determines the path rules, not the OS running the plugin. On Windows a detached PowerShell
supervisor owns a private Job Object and admits Bash before giving it the command. This lets the command survive
worker and server restarts without relying on an open process connection. If Bash exits first, the job stays
running and stoppable until its children finish, then reports Bash's exit code. Stop is forceful: the supervisor
confirms that the Job Object is empty before reporting success. If confirmation fails, check `job_list` and
`job_output`; a lost supervisor does not prove that its children stopped.

## Test

```sh
npm test
```

## Credit

The idea comes from [pi-processes](https://github.com/aliou/pi-processes) for the Pi coding agent. The way a Pi Roam
plugin keeps a watcher and wakes the agent follows
[Background Bash](https://github.com/EstebanForge/pi-roam-plugins/tree/main/plugins/background-bash), which runs jobs on
the Pi's own machine only. Both are under the MIT licence.
